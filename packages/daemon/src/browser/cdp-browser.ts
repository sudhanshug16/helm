import type { BrowserAction, BrowserActionResult, PodBrowserTab } from "@helm/protocol";
import { CLICK_POINT_BODY, FOCUS_REF_BODY, TYPE_PREPARE_BODY, domSelectBody, findRef } from "../../../../apps/desktop/ardia-plugin/src/shared/action-scripts";
import { AGENT_SCREENSHOT, agentScreenshotParams, type ScreenshotMetrics } from "../../../../apps/desktop/ardia-plugin/src/shared/agent-screenshot";
import { SNAPSHOT_SCRIPT } from "../../../../apps/desktop/ardia-plugin/src/shared/aria-snapshot";
import { keyChord } from "../../../../apps/desktop/ardia-plugin/src/shared/cdp-input";
import { connectCdp, detectChromiumBinary, launchChromium, type CdpEvent, type CdpTransport, type RemoteCdp } from "./cdp-transport";
import { BrowserError, MAY_HAVE_WORKED } from "./ardia-hub";
import { checkInBlood, PAGE_FACTS_SCRIPT, type PageFacts } from "./public-page";
import type { WebAppsStore } from "./web-apps";

export { chromiumArgs, detectChromiumBinary, type CdpTransport, type CdpEvent } from "./cdp-transport";

type Tab = {
  info: PodBrowserTab;
  targetId: string;
  sessionId: string;
  /** Its own cookies and storage, in Blood. */
  contextId?: string;
  refresh?: Promise<void>;
  refreshPending: boolean;
  /** When somebody last opened it, chose it or did something in it. */
  usedAt: number;
  mainFrameId?: string;
  /** Ends the action running on this tab. */
  cancel?: (error: BrowserError) => void;
};
type Detection = { available: boolean; binaryPath?: string; engine?: string; error?: string };
type OpenTab = { url?: string; appId?: string; pinned?: boolean; activate?: boolean };
type Navigation = { url?: string; action?: "back" | "forward" | "reload" };
type UpdateTab = { tabId: number; pinned?: boolean; active?: boolean };
type History = { currentIndex: number; entries: { id: number; url: string }[] };
type Command = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

/** Agents seldom close their tabs, and each is a few processes and up to 100 MB or more. Above this many the longest unused one closes. */
export const MAX_TABS = 20;

const isTimeout = (error: unknown): boolean => error instanceof BrowserError && error.code === "timeout";

const IS_PASSWORD_BODY = "return el.type === 'password';";
/** The focus inside a web component is behind its shadow root. */
const FOCUS_IS_PASSWORD = "(() => { let el = document.activeElement; while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement; return el?.type === 'password'; })()";

function navigationUrl(raw: string): string {
  const input = raw.trim();
  if (input === "about:blank") return input;
  if (/^(file|javascript|data):/i.test(input)) throw new Error("Browser tabs require an HTTP or HTTPS URL");
  const hostWithPort = /^[^/:]+:\d+(?:[/?#]|$)/.test(input);
  const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(input) && !hostWithPort ? input : `https://${input}`);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Browser tabs require an HTTP or HTTPS URL");
  return url.href;
}

/** A browser of the pod's own: Chromium, started here when it is needed, or with `blood` the Blood Browser at that address. */
export class CdpBrowserPod {
  private readonly tabs = new Map<number, Tab>();
  // Numbered apart from Ardia's tabs, and Blood's apart from Chromium's.
  private nextTabId: number;
  private detection?: Detection;
  private transport?: CdpTransport;
  private starting?: Promise<CdpTransport>;
  private stopping = false;
  private connectionCleanup?: Promise<void>;
  private opening: Promise<unknown> = Promise.resolve();
  private userAgent = "";
  /** How often Stop all was pressed: what began before the last press must not go on. */
  private stops = 0;
  private stopReason = "";
  private idleTimer?: ReturnType<typeof setTimeout>;
  private probing = false;

  constructor(private readonly opts: {
    profileDir: string;
    headless: boolean;
    enabled?: boolean;
    env?: Record<string, string | undefined>;
    webApps: Pick<WebAppsStore, "listApps">;
    transport?: CdpTransport;
    blood?: RemoteCdp;
    /** Closes the browser, and with it every tab, after this long without use. Its profile stays. */
    idleMs?: number;
  }) {
    this.nextTabId = opts.blood ? 2_000_000_000 : 1_000_000_000;
  }

  get engine(): "blood" | "chromium" { return this.opts.blood ? "blood" : "chromium"; }

  async detect(): Promise<Detection> {
    if (!this.detection) {
      const elsewhere = this.opts.transport || this.opts.blood;
      const binaryPath = this.opts.enabled === false || elsewhere ? undefined : detectChromiumBinary(this.opts.env);
      this.detection = this.opts.enabled === false ? { available: false, error: "Managed browser is disabled" }
        : elsewhere || binaryPath ? { available: true, binaryPath, engine: this.engine }
        : { available: false, error: "No Chrome or Chromium executable detected" };
    }
    return this.detection;
  }

  get available(): boolean { return this.detection?.available ?? false; }
  get running(): boolean { return !!this.transport; }
  /** Without a tabId: whether it has any. */
  hasTab(tabId?: number): boolean { return tabId === undefined ? this.tabs.size > 0 : this.tabs.has(tabId); }

  private async connect(): Promise<CdpTransport> {
    if (this.stopping) throw new BrowserError("Browser is stopping", "unavailable");
    if (this.transport) return this.transport;
    this.starting ??= (async () => {
      await this.connectionCleanup;
      const detection = await this.detect();
      if (!detection.available) throw new BrowserError(detection.error ?? "Chromium unavailable", "unavailable");
      const transport = this.opts.transport
        ?? (this.opts.blood ? await connectCdp(this.opts.blood) : await launchChromium(detection.binaryPath!, this.opts.profileDir, this.opts.headless));
      let disconnected = false;
      transport.onClose(() => {
        disconnected = true;
        this.drop(transport);
      });
      transport.onEvent((event) => {
        if (this.transport === transport) this.onEvent(event);
      });
      try {
        const version = await transport.send<{ userAgent: string }>("Browser.getVersion");
        this.userAgent = version.userAgent.replace(/HeadlessChrome\//g, "Chrome/");
        await transport.send("Target.setDiscoverTargets", { discover: true });
        if (disconnected || this.stopping) throw new BrowserError("The browser disconnected during startup", "unavailable");
        this.transport = transport;
        return transport;
      } catch (error) {
        await transport.close();
        throw error;
      }
    })().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  /** Ends this browser, and every tab with it. The next use starts another. */
  private drop(transport: CdpTransport): void {
    if (this.transport !== transport) return;
    this.transport = undefined;
    this.clearTabs();
    this.connectionCleanup = transport.close().catch(() => {});
  }

  /** A command for the browser itself, not for a page. A Chromium that doesn't answer one is broken, and is ended. */
  private async command<T = unknown>(transport: CdpTransport, method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> {
    try {
      return await transport.send<T>(method, params, sessionId);
    } catch (error) {
      if (isTimeout(error) && !this.opts.blood) this.drop(transport);
      throw error;
    }
  }

  /**
   * After a step that took too long. That can be the page's own doing. But a Chromium that ran out of processes, say, looks fine for ever
   * while no page in it answers, and then an empty one doesn't either.
   */
  private async probe(): Promise<void> {
    const { transport } = this;
    if (!transport || this.opts.blood || this.probing) return;
    this.probing = true;
    try {
      const { targetId } = await this.command<{ targetId: string }>(transport, "Target.createTarget", { url: "about:blank", background: true });
      const { sessionId } = await this.command<{ sessionId: string }>(transport, "Target.attachToTarget", { targetId, flatten: true });
      await this.command(transport, "Page.enable", {}, sessionId);
      await this.command(transport, "Target.closeTarget", { targetId });
    } catch {
      // Ended, or gone by itself.
    } finally {
      this.probing = false;
    }
  }

  /** Starts the idle time again. */
  private used(): void {
    clearTimeout(this.idleTimer);
    if (!this.opts.idleMs) return;
    this.idleTimer = setTimeout(() => {
      const { transport } = this;
      if (!transport) return;
      if ([...this.tabs.values()].some(({ info }) => info.agentActive)) return this.used();
      this.drop(transport);
    }, this.opts.idleMs);
    this.idleTimer.unref?.();
  }

  private send<T = unknown>(tab: Tab, method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.transport || this.tabs.get(tab.info.tabId) !== tab) {
      return Promise.reject(new BrowserError("Browser tab is closed", "no_tab"));
    }
    return this.transport.send<T>(method, params, tab.sessionId);
  }

  private requireTab(tabId: number): Tab {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new BrowserError(`No pod browser tab ${tabId}. It may have been closed because it was not used for long: open the page again.`, "no_tab");
    return tab;
  }

  private orderedTabs(): PodBrowserTab[] {
    return [...this.tabs.values()].map(({ info }) => ({ ...info })).sort((a, b) => Number(b.pinned) - Number(a.pinned));
  }

  async listTabs(): Promise<PodBrowserTab[]> {
    const transport = this.transport;
    if (transport && this.tabs.size) {
      const { targetInfos } = await this.command<{ targetInfos: { targetId: string }[] }>(transport, "Target.getTargets");
      if (transport === this.transport) {
        const live = new Set(targetInfos.map(({ targetId }) => targetId));
        for (const tab of this.tabs.values()) if (!live.has(tab.targetId)) this.removeTab(tab);
      }
    }
    return this.orderedTabs();
  }

  openTab(input: OpenTab = {}): Promise<{ tab: PodBrowserTab; tabs: PodBrowserTab[] }> {
    const { stops } = this;
    const checkStopped = () => {
      if (this.stops !== stops) throw new BrowserError(this.stopReason, "stopped");
    };
    const opening = this.opening.then(async () => {
      try {
        checkStopped();
        this.used();
        return await this.createTab(input, checkStopped);
      } catch (error) {
        checkStopped(); // Whatever failed because of a stop is reported as one.
        throw error;
      } finally {
        this.used();
      }
    });
    this.opening = opening.catch(() => {});
    return opening;
  }

  private async createTab(input: OpenTab, checkStopped: () => void): Promise<{ tab: PodBrowserTab; tabs: PodBrowserTab[] }> {
    let url = input.url;
    if (input.appId) {
      await this.listTabs();
      const existing = [...this.tabs.values()].find(({ info }) => info.appId === input.appId);
      if (existing) return this.updateTab({ tabId: existing.info.tabId, active: true, pinned: input.pinned });
      const app = this.opts.webApps.listApps().find(({ id }) => id === input.appId);
      if (!app) throw new Error(`Unknown Web App: ${input.appId}`);
      url = app.url;
    }
    const destination = navigationUrl(url ?? "about:blank");
    this.makeRoom();
    const tab = await this.emptyTab(input, checkStopped).catch((error) => {
      if (!isTimeout(error) || this.opts.blood) throw error;
      checkStopped();
      return this.emptyTab(input, checkStopped); // In a new Chromium: that one was broken.
    });
    try {
      if (destination !== "about:blank") await this.navigate(tab, { url: destination });
      return await this.updateTab({ tabId: tab.info.tabId, active: input.activate ?? true });
    } catch (error) {
      this.removeTab(tab);
      await this.transport?.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
      throw error;
    }
  }

  /** Closes what was not used for longest, so that one more tab stays within {@link MAX_TABS}. */
  private makeRoom(): void {
    const closable = [...this.tabs.values()].filter(({ info }) => !info.pinned && !info.agentActive).sort((a, b) => a.usedAt - b.usedAt);
    for (const tab of closable.slice(0, Math.max(0, this.tabs.size + 1 - MAX_TABS))) {
      this.removeTab(tab);
      void this.transport?.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    }
  }

  private async emptyTab(input: OpenTab, checkStopped: () => void): Promise<Tab> {
    const transport = await this.connect();
    checkStopped();
    const contextId = this.opts.blood
      ? (await transport.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true })).browserContextId
      : undefined;
    const { targetId } = await this.command<{ targetId: string }>(transport, "Target.createTarget", {
      url: "about:blank", background: input.activate === false, ...(contextId && { browserContextId: contextId }),
    });
    let tab: Tab | undefined;
    try {
      const { sessionId } = await this.command<{ sessionId: string }>(transport, "Target.attachToTarget", { targetId, flatten: true });
      checkStopped();
      const tabId = this.nextTabId++;
      tab = {
        targetId, sessionId, contextId,
        info: {
          tabId, url: "about:blank", title: "", appId: input.appId, pinned: input.pinned ?? false,
          active: false, agentActive: false, loading: false, canGoBack: false, canGoForward: false,
        },
        refreshPending: false,
        usedAt: performance.now(),
      };
      this.tabs.set(tabId, tab);
      const ua = { userAgent: this.userAgent };
      // An empty page answers these at once, so they also show whether the browser works at all.
      const first = (method: string, params?: Record<string, unknown>) => this.command(transport, method, params, sessionId);
      await Promise.all([
        first("Page.enable"),
        first("Network.setUserAgentOverride", ua),
        first("Emulation.setUserAgentOverride", ua),
        first("Page.addScriptToEvaluateOnNewDocument", {
          source: "Object.defineProperty(navigator, 'webdriver', { get: () => undefined });",
        }),
      ]);
      this.requireTab(tabId);
      return tab;
    } catch (error) {
      if (tab) this.removeTab(tab);
      if (this.transport === transport) await transport.send("Target.closeTarget", { targetId }).catch(() => {});
      throw error;
    }
  }

  async closeTab(tabId: number): Promise<{ ok: boolean; tabs: PodBrowserTab[] }> {
    const tab = this.tabs.get(tabId);
    const transport = this.transport;
    if (!tab || !transport) return { ok: false, tabs: this.orderedTabs() };
    const { success } = await this.command<{ success: boolean }>(transport, "Target.closeTarget", { targetId: tab.targetId });
    if (success) this.removeTab(tab);
    return { ok: success || !this.tabs.has(tabId), tabs: this.orderedTabs() };
  }

  async updateTab(input: UpdateTab): Promise<{ tab: PodBrowserTab; tabs: PodBrowserTab[] }> {
    const tab = this.requireTab(input.tabId);
    if (input.active) {
      tab.usedAt = performance.now();
      if (this.transport) await this.command(this.transport, "Target.activateTarget", { targetId: tab.targetId });
      this.requireTab(input.tabId);
      for (const other of this.tabs.values()) {
        if (other !== tab) other.info.active = false;
      }
    }
    if (input.pinned !== undefined) tab.info.pinned = input.pinned;
    if (input.active !== undefined) tab.info.active = input.active;
    return { tab: { ...tab.info }, tabs: this.orderedTabs() };
  }

  /**
   * Ends every running action and closes every tab, also one that is still opening. No agent can go on in a tab even when
   * Chromium does not close it; that is an error only if the page is really still there.
   */
  async stopAll(reason = "Browser actions stopped"): Promise<void> {
    this.stops++;
    this.stopReason = reason;
    const { transport } = this;
    if (!transport) return;
    const targets = [...this.tabs.values()].map((tab) => {
      tab.cancel?.(new BrowserError(reason, "stopped"));
      this.removeTab(tab);
      return tab.targetId;
    });
    const closed = await Promise.allSettled(targets.map((targetId) => transport.send<{ success: boolean }>("Target.closeTarget", { targetId })));
    const failed = targets.filter((_, i) => {
      const result = closed[i]!;
      return result.status === "rejected" || !result.value.success;
    });
    if (!failed.length || transport !== this.transport) return;
    const { targetInfos } = await transport.send<{ targetInfos: { targetId: string }[] }>("Target.getTargets");
    const open = targetInfos.filter(({ targetId }) => failed.includes(targetId)).length;
    if (open) throw new BrowserError(`Agents were stopped, but ${open} browser tab${open === 1 ? "" : "s"} did not close`);
  }

  /** Whether Blood can show the page in this tab: why not, or undefined. */
  async checkPublicPage(tabId: number): Promise<string | undefined> {
    const { stops } = this;
    const tab = this.requireTab(tabId);
    try {
      const why = await checkInBlood(() => this.evaluate<PageFacts>(tab, PAGE_FACTS_SCRIPT));
      await this.refresh(tab);
      return why;
    } catch (error) {
      if (this.stops !== stops) throw new BrowserError(this.stopReason, "stopped"); // Then Chromium must not open it either.
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.idleTimer);
    const transport = this.transport;
    if (transport) {
      this.transport = undefined;
      this.clearTabs();
      await transport.close();
    }
    await this.starting?.catch(() => {});
    await this.connectionCleanup;
  }

  private clearTabs(): void {
    for (const tab of this.tabs.values()) this.removeTab(tab);
  }

  private removeTab(tab: Tab, why = "Browser tab is closed"): void {
    if (!this.tabs.delete(tab.info.tabId)) return;
    tab.cancel?.(new BrowserError(why, "no_tab"));
    if (tab.contextId) void this.transport?.send("Target.disposeBrowserContext", { browserContextId: tab.contextId }).catch(() => {});
    if (tab.info.active && !this.stopping) {
      const next = [...this.tabs.values()].at(-1);
      if (next) next.info.active = true;
    }
  }

  private history(tab: Tab, send: Command = (method, params) => this.send(tab, method, params)): Promise<History> {
    return send<History>("Page.getNavigationHistory");
  }

  private async navigate(tab: Tab, input: Navigation, send: Command = (method, params) => this.send(tab, method, params)): Promise<void> {
    if (input.action === "reload") {
      await send("Page.reload");
    } else if (input.action) {
      const { currentIndex, entries } = await this.history(tab, send);
      const entry = entries[currentIndex + (input.action === "back" ? -1 : 1)];
      if (entry) await send("Page.navigateToHistoryEntry", { entryId: entry.id });
    } else if (input.url !== undefined) {
      const url = navigationUrl(input.url);
      const { errorText, isDownload } = await send<{ errorText?: string; isDownload?: boolean }>("Page.navigate", { url });
      if (errorText || isDownload) throw new Error(errorText ?? "Navigation opened a download");
    } else {
      throw new Error("A URL or navigation action is required");
    }
    await this.refresh(tab);
  }

  private refresh(tab: Tab): Promise<void> {
    tab.refreshPending = true;
    tab.refresh ??= (async () => {
      while (tab.refreshPending && this.hasTab(tab.info.tabId)) {
        tab.refreshPending = false;
        const [history, page] = await Promise.allSettled([
          this.history(tab),
          this.evaluate<{ title: string; icon?: string }>(tab,
            "({ title: document.title, icon: document.querySelector('link[rel~=icon]')?.href })"),
        ]);
        if (history.status === "fulfilled") {
          const { entries, currentIndex } = history.value;
          tab.info.canGoBack = currentIndex > 0;
          tab.info.canGoForward = currentIndex < entries.length - 1;
          tab.info.url = entries[currentIndex]?.url ?? tab.info.url;
        }
        if (page.status === "fulfilled" && page.value) {
          tab.info.title = page.value.title;
          tab.info.favIconUrl = page.value.icon;
        }
      }
    })().finally(() => { tab.refresh = undefined; });
    return tab.refresh;
  }

  private onEvent({ method, params, sessionId }: CdpEvent): void {
    const tab = [...this.tabs.values()].find((candidate) => sessionId ? candidate.sessionId === sessionId
      : candidate.targetId === (params.targetId ?? params.targetInfo?.targetId) || candidate.sessionId === params.sessionId);
    if (!tab) return;
    switch (method) {
      case "Target.targetDestroyed":
      case "Target.detachedFromTarget":
        this.removeTab(tab);
        return;
      case "Target.targetCrashed":
        this.removeTab(tab, "The page crashed and its tab is closed. Open it again.");
        void this.transport?.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
        return;
      case "Target.targetInfoChanged":
        tab.info.title = params.targetInfo.title;
        tab.info.url = params.targetInfo.url;
        break;
      case "Page.frameNavigated":
        if (params.frame.parentId) return;
        tab.mainFrameId = params.frame.id;
        tab.info.url = params.frame.url;
        tab.info.favIconUrl = undefined;
        break;
      case "Page.navigatedWithinDocument":
        if (tab.mainFrameId && tab.mainFrameId !== params.frameId) return;
        tab.info.url = params.url;
        break;
      case "Page.frameStartedLoading":
        if (tab.mainFrameId && tab.mainFrameId !== params.frameId) return;
        tab.info.loading = true;
        break;
      case "Page.frameStoppedLoading":
        if (tab.mainFrameId && tab.mainFrameId !== params.frameId) return;
        tab.info.loading = false;
        break;
      case "Page.loadEventFired":
        tab.info.loading = false;
        break;
      default:
        return;
    }
    void this.refresh(tab);
  }

  private async evaluate<T>(tab: Tab, expression: string, send: Command = (method, params) => this.send(tab, method, params)): Promise<T> {
    const reply = await send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      "Runtime.evaluate", { expression, returnByValue: true },
    );
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  }

  async action(input: { requestId: string; tabId?: number; action: BrowserAction; timeoutMs?: number }): Promise<BrowserActionResult & { tabId: number }> {
    const started = performance.now();
    const tab = input.tabId !== undefined ? this.requireTab(input.tabId)
      : [...this.tabs.values()].find(({ info }) => info.active) ?? [...this.tabs.values()].at(-1)
        ?? this.requireTab((await this.openTab()).tab.tabId);
    const timeoutMs = input.timeoutMs ?? 15_000;
    const check = () => {
      if (performance.now() - started >= timeoutMs) throw new BrowserError(`Browser action timed out. ${MAY_HAVE_WORKED}`, "timeout");
    };
    check();
    const send: Command = (method, params) => {
      check();
      return this.send(tab, method, params);
    };
    const base = { requestId: input.requestId as BrowserActionResult["requestId"], tabId: tab.info.tabId };
    if (tab.info.agentActive) return { ...base, ok: false, error: "Another agent action is active on this tab" };
    tab.info.agentActive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.performAction(tab, input.action, send, check),
        new Promise<never>((_, reject) => {
          tab.cancel = reject;
          timer = setTimeout(() => reject(new BrowserError(`Browser action timed out. ${MAY_HAVE_WORKED}`, "timeout")), Math.max(0, timeoutMs - (performance.now() - started)));
        }),
      ]);
      check();
      return { ...base, ...result, ok: true, url: tab.info.url, title: tab.info.title, durationMs: performance.now() - started };
    } catch (error) {
      if (isTimeout(error) && input.action.kind !== "wait") void this.probe();
      return { ...base, ok: false, error: error instanceof Error ? error.message : String(error), durationMs: performance.now() - started };
    } finally {
      clearTimeout(timer);
      tab.cancel = undefined;
      tab.info.agentActive = false;
      tab.usedAt = performance.now();
      this.used();
    }
  }

  private async performAction(tab: Tab, action: BrowserAction, send: Command, check: () => void): Promise<Partial<BrowserActionResult>> {
    const evaluate = <T>(expression: string) => this.evaluate<T>(tab, expression, send);
    const press = async (key: string, modifiers?: number) => {
      for (const event of keyChord(key, modifiers)) await send("Input.dispatchKeyEvent", event);
    };
    if (this.opts.blood && (action.kind === "type" || action.kind === "press") && await evaluate<boolean>(action.ref ? findRef(action.ref, IS_PASSWORD_BODY) : FOCUS_IS_PASSWORD)) {
      throw new Error("This is a password field in Blood Browser, whose encryption is unaudited. Open the page with mode managed-pod or user-chrome to sign in.");
    }
    switch (action.kind) {
      case "snapshot_aria":
        return { ariaSnapshot: await evaluate<string>(SNAPSHOT_SCRIPT) };
      case "click": {
        const point = await evaluate<{ x: number; y: number }>(findRef(action.ref, CLICK_POINT_BODY));
        const button = { ...point, button: "left", clickCount: 1 };
        await send("Input.dispatchMouseEvent", { ...point, type: "mouseMoved", button: "none", buttons: 0 });
        await send("Input.dispatchMouseEvent", { ...button, type: "mousePressed", buttons: 1 });
        await send("Input.dispatchMouseEvent", { ...button, type: "mouseReleased", buttons: 0 });
        break;
      }
      case "hover": {
        const point = await evaluate<{ x: number; y: number }>(findRef(action.ref, CLICK_POINT_BODY));
        await send("Input.dispatchMouseEvent", { ...point, type: "mouseMoved", button: "none", buttons: 0 });
        break;
      }
      case "dialog":
        try {
          await send("Page.handleJavaScriptDialog", { accept: action.accept, ...(action.promptText !== undefined && { promptText: action.promptText }) });
        } catch (error) {
          throw new Error(`No JavaScript dialog is open on this tab (${error instanceof Error ? error.message : String(error)})`);
        }
        break;
      case "type":
        await evaluate(findRef(action.ref, TYPE_PREPARE_BODY));
        if (action.text) await send("Input.insertText", { text: action.text });
        else await press("Backspace");
        if (action.submit) await press("Enter");
        break;
      case "select":
        await evaluate(findRef(action.ref, domSelectBody(action.value)));
        break;
      case "press":
        if (action.ref) await evaluate(findRef(action.ref, FOCUS_REF_BODY));
        await press(action.key, action.modifiers);
        break;
      case "scroll": {
        const x = action.direction === "left" ? -action.amount : action.direction === "right" ? action.amount : 0;
        const y = action.direction === "up" ? -action.amount : action.direction === "down" ? action.amount : 0;
        await evaluate(`window.scrollBy(${x}, ${y})`);
        break;
      }
      case "wait":
        if (action.text) {
          const deadline = action.ms ? performance.now() + action.ms : Infinity;
          while (!(await evaluate<boolean>(`document.body?.innerText.includes(${JSON.stringify(action.text)}) ?? false`))) {
            if (performance.now() >= deadline) throw new BrowserError("Timed out waiting for browser text", "timeout");
            await Bun.sleep(Math.min(100, deadline - performance.now()));
            check();
          }
        } else {
          await Bun.sleep(action.ms ?? 500);
        }
        break;
      case "navigate":
        await this.navigate(tab, { url: action.url }, send);
        break;
      case "go_back":
        await this.navigate(tab, { action: "back" }, send);
        break;
      case "go_forward":
        await this.navigate(tab, { action: "forward" }, send);
        break;
      case "reload":
        await this.navigate(tab, { action: "reload" }, send);
        break;
      case "screenshot": {
        const metrics = await send<ScreenshotMetrics>("Page.getLayoutMetrics");
        const { data } = await send<{ data: string }>("Page.captureScreenshot", agentScreenshotParams(metrics, action.fullPage));
        return { screenshot: { mimeType: AGENT_SCREENSHOT.mimeType, base64: data } };
      }
    }
    return {};
  }
}
