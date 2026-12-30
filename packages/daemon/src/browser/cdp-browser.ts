import type {
  BrowserAction, BrowserActionResult, BrowserStreamClientMessage, BrowserStreamServerMessage, PodBrowserTab,
} from "@helm/protocol";
import { CLICK_POINT_BODY, FOCUS_REF_BODY, TYPE_PREPARE_BODY, domSelectBody, findRef } from "../../../../apps/desktop/ardia-plugin/src/shared/action-scripts";
import { AGENT_SCREENSHOT, agentScreenshotParams, type ScreenshotMetrics } from "../../../../apps/desktop/ardia-plugin/src/shared/agent-screenshot";
import { SNAPSHOT_SCRIPT } from "../../../../apps/desktop/ardia-plugin/src/shared/aria-snapshot";
import { keyChord, keyEvent } from "../../../../apps/desktop/ardia-plugin/src/shared/cdp-input";
import { detectChromiumBinary, launchChromium, type CdpEvent, type CdpTransport } from "./cdp-transport";
import { BrowserError } from "./extension-hub";
import type { WebAppsStore } from "./web-apps";

export { chromiumArgs, detectChromiumBinary, type CdpTransport, type CdpEvent } from "./cdp-transport";

export interface BrowserStreamViewer {
  sendJson(message: BrowserStreamServerMessage): void;
  sendBinary(jpeg: Uint8Array): void;
}

type Viewport = { width: number; height: number; dpr: number; quality: number };
type Tab = {
  info: PodBrowserTab;
  targetId: string;
  sessionId: string;
  viewers: Set<BrowserStreamViewer>;
  viewport: Viewport;
  /** Device scale emulated for viewers; it stays on after the last one leaves. */
  emulatedDpr?: number;
  casting: boolean;
  streamWork: Promise<void>;
  resizeTimer?: ReturnType<typeof setTimeout>;
  refresh?: Promise<void>;
  refreshPending: boolean;
  mainFrameId?: string;
  takeoverVersion: number;
};
type Detection = { available: boolean; binaryPath?: string; engine?: string; error?: string };
type OpenTab = { url?: string; appId?: string; pinned?: boolean; activate?: boolean };
type Navigation = { tabId: number; url?: string; action?: "back" | "forward" | "reload" };
type UpdateTab = { tabId: number; pinned?: boolean; active?: boolean; paused?: boolean };
type History = { currentIndex: number; entries: { id: number; url: string }[] };
type Command = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

const defaultViewport: Viewport = { width: 1280, height: 800, dpr: 1, quality: 78 };
const mouseTypes = { move: "mouseMoved", down: "mousePressed", up: "mouseReleased", wheel: "mouseWheel" };

function navigationUrl(raw: string): string {
  const input = raw.trim();
  if (input === "about:blank") return input;
  if (/^(file|javascript|data):/i.test(input)) throw new Error("Browser tabs require an HTTP or HTTPS URL");
  const hostWithPort = /^[^/:]+:\d+(?:[/?#]|$)/.test(input);
  const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(input) && !hostWithPort ? input : `https://${input}`);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Browser tabs require an HTTP or HTTPS URL");
  return url.href;
}

export class CdpBrowserPod {
  private readonly tabs = new Map<number, Tab>();
  // Keep pod tab IDs separate from ordinary Chrome extension and Playwright tab IDs.
  private nextTabId = 1_000_000_000;
  private detection?: Detection;
  private transport?: CdpTransport;
  private starting?: Promise<CdpTransport>;
  private stopping = false;
  private connectionCleanup?: Promise<void>;
  private opening: Promise<unknown> = Promise.resolve();
  private userAgent = "";

  constructor(private readonly opts: {
    profileDir: string;
    headless: boolean;
    enabled?: boolean;
    env?: Record<string, string | undefined>;
    webApps: Pick<WebAppsStore, "listApps">;
    transport?: CdpTransport;
  }) {}

  async detect(): Promise<Detection> {
    if (!this.detection) {
      const binaryPath = this.opts.enabled === false || this.opts.transport ? undefined : detectChromiumBinary(this.opts.env);
      this.detection = this.opts.enabled === false ? { available: false, error: "Managed browser is disabled" }
        : this.opts.transport || binaryPath ? { available: true, binaryPath, engine: "chromium" }
        : { available: false, error: "No Chrome or Chromium executable detected" };
    }
    return this.detection;
  }

  get available(): boolean { return this.detection?.available ?? false; }
  get running(): boolean { return !!this.transport; }
  hasTab(tabId: number): boolean { return this.tabs.has(tabId); }

  private async connect(): Promise<CdpTransport> {
    if (this.stopping) throw new BrowserError("Browser is stopping", "unavailable");
    if (this.transport) return this.transport;
    this.starting ??= (async () => {
      await this.connectionCleanup;
      const detection = await this.detect();
      if (!detection.available) throw new BrowserError(detection.error ?? "Chromium unavailable", "unavailable");
      const transport = this.opts.transport ?? await launchChromium(detection.binaryPath!, this.opts.profileDir, this.opts.headless);
      let disconnected = false;
      transport.onClose(() => {
        disconnected = true;
        if (this.transport !== transport) return;
        this.transport = undefined;
        this.clearTabs();
        this.connectionCleanup = transport.close().catch(() => {});
      });
      transport.onEvent((event) => {
        if (this.transport === transport) this.onEvent(event);
      });
      try {
        const version = await transport.send<{ userAgent: string }>("Browser.getVersion");
        this.userAgent = version.userAgent.replace(/HeadlessChrome\//g, "Chrome/");
        await transport.send("Target.setDiscoverTargets", { discover: true });
        if (disconnected || this.stopping) throw new BrowserError("Chromium disconnected during startup", "unavailable");
        this.transport = transport;
        return transport;
      } catch (error) {
        await transport.close();
        throw error;
      }
    })().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  private send<T = unknown>(tab: Tab, method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.transport || this.tabs.get(tab.info.tabId) !== tab) {
      return Promise.reject(new BrowserError("Browser tab is closed", "no_tab"));
    }
    return this.transport.send<T>(method, params, tab.sessionId);
  }

  private requireTab(tabId: number): Tab {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new BrowserError(`No pod browser tab ${tabId}`, "no_tab");
    return tab;
  }

  private orderedTabs(): PodBrowserTab[] {
    return [...this.tabs.values()].map(({ info }) => ({ ...info })).sort((a, b) => Number(b.pinned) - Number(a.pinned));
  }

  async listTabs(): Promise<PodBrowserTab[]> {
    const transport = this.transport;
    if (transport && this.tabs.size) {
      const { targetInfos } = await transport.send<{ targetInfos: { targetId: string }[] }>("Target.getTargets");
      if (transport === this.transport) {
        const live = new Set(targetInfos.map(({ targetId }) => targetId));
        for (const tab of this.tabs.values()) if (!live.has(tab.targetId)) this.removeTab(tab);
      }
    }
    return this.orderedTabs();
  }

  openTab(input: OpenTab = {}): Promise<{ tab: PodBrowserTab; tabs: PodBrowserTab[] }> {
    const opening = this.opening.then(() => this.createTab(input));
    this.opening = opening.catch(() => {});
    return opening;
  }

  private async createTab(input: OpenTab): Promise<{ tab: PodBrowserTab; tabs: PodBrowserTab[] }> {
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
    const transport = await this.connect();
    const { targetId } = await transport.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank", background: input.activate === false,
    });
    let tab: Tab | undefined;
    try {
      const { sessionId } = await transport.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      const tabId = this.nextTabId++;
      tab = {
        targetId, sessionId,
        info: {
          tabId, url: "about:blank", title: "", appId: input.appId, pinned: input.pinned ?? false,
          active: false, paused: false, agentActive: false, loading: false, canGoBack: false, canGoForward: false,
        },
        viewers: new Set(), viewport: { ...defaultViewport }, casting: false, streamWork: Promise.resolve(),
        takeoverVersion: 0, refreshPending: false,
      };
      this.tabs.set(tabId, tab);
      const ua = { userAgent: this.userAgent };
      await Promise.all([
        this.send(tab, "Page.enable"),
        this.send(tab, "Network.setUserAgentOverride", ua),
        this.send(tab, "Emulation.setUserAgentOverride", ua),
        this.send(tab, "Page.addScriptToEvaluateOnNewDocument", {
          source: "Object.defineProperty(navigator, 'webdriver', { get: () => undefined });",
        }),
      ]);
      if (destination !== "about:blank") await this.navigateTab({ tabId, url: destination });
      return this.updateTab({ tabId, active: input.activate ?? true });
    } catch (error) {
      if (tab) this.removeTab(tab);
      await transport.send("Target.closeTarget", { targetId }).catch(() => {});
      throw error;
    }
  }

  async closeTab(tabId: number): Promise<{ ok: boolean; tabs: PodBrowserTab[] }> {
    const tab = this.tabs.get(tabId);
    const transport = this.transport;
    if (!tab || !transport) return { ok: false, tabs: this.orderedTabs() };
    const { success } = await transport.send<{ success: boolean }>("Target.closeTarget", { targetId: tab.targetId });
    if (success) this.removeTab(tab);
    return { ok: success || !this.tabs.has(tabId), tabs: this.orderedTabs() };
  }

  async updateTab(input: UpdateTab): Promise<{ tab: PodBrowserTab; tabs: PodBrowserTab[] }> {
    const tab = this.requireTab(input.tabId);
    if (input.active) {
      await this.transport?.send("Target.activateTarget", { targetId: tab.targetId });
      this.requireTab(input.tabId);
      for (const other of this.tabs.values()) {
        if (other !== tab && other.info.active) {
          other.info.active = false;
          this.meta(other);
        }
      }
    }
    if (input.pinned !== undefined) tab.info.pinned = input.pinned;
    if (input.active !== undefined) tab.info.active = input.active;
    if (input.paused !== undefined) this.setPaused(tab, input.paused);
    this.meta(tab);
    return { tab: { ...tab.info }, tabs: this.orderedTabs() };
  }

  private setPaused(tab: Tab, paused: boolean): void {
    if (paused && !tab.info.paused) tab.takeoverVersion++;
    tab.info.paused = paused;
  }

  requestTakeover(tabId: number, _reason: string): void {
    const tab = this.requireTab(tabId);
    this.setPaused(tab, true);
    this.meta(tab);
  }

  async stopAll(): Promise<void> {
    for (const tab of this.tabs.values()) this.requestTakeover(tab.info.tabId, "Browser actions stopped");
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const transport = this.transport;
    if (transport) {
      await Promise.allSettled([...this.tabs.values()].map(async (tab) => {
        await tab.streamWork;
        if (tab.casting) await this.send(tab, "Page.stopScreencast");
      }));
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

  private removeTab(tab: Tab): void {
    if (!this.tabs.delete(tab.info.tabId)) return;
    clearTimeout(tab.resizeTimer);
    for (const viewer of tab.viewers) viewer.sendJson({ type: "closed", tabId: tab.info.tabId });
    tab.viewers.clear();
    if (tab.info.active && !this.stopping) {
      const next = [...this.tabs.values()].at(-1);
      if (next) {
        next.info.active = true;
        this.meta(next);
      }
    }
  }

  private meta(tab: Tab): void {
    for (const viewer of tab.viewers) viewer.sendJson({ type: "meta", tab: { ...tab.info } });
  }

  private history(tab: Tab, send: Command = (method, params) => this.send(tab, method, params)): Promise<History> {
    return send<History>("Page.getNavigationHistory");
  }

  private async navigate(tab: Tab, input: Omit<Navigation, "tabId">, send: Command): Promise<void> {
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

  async navigateTab(input: Navigation): Promise<PodBrowserTab> {
    const tab = this.requireTab(input.tabId);
    await this.navigate(tab, input, (method, params) => this.send(tab, method, params));
    return { ...tab.info };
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
        this.meta(tab);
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
      case "Page.screencastFrame": {
        void this.send(tab, "Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
        if (!tab.viewers.size) return;
        const jpeg = Buffer.from(params.data, "base64");
        for (const viewer of tab.viewers) viewer.sendBinary(jpeg);
        return;
      }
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
    this.meta(tab);
    void this.refresh(tab);
  }

  attachViewer(tabId: number, viewer: BrowserStreamViewer, viewport?: Viewport): Promise<void> {
    const tab = this.requireTab(tabId);
    tab.viewers.add(viewer);
    viewer.sendJson({ type: "meta", tab: { ...tab.info } });
    if (viewport) tab.viewport = { ...viewport };
    return this.syncScreencast(tab, !!viewport);
  }

  detachViewer(tabId: number, viewer: BrowserStreamViewer): void {
    const tab = this.tabs.get(tabId);
    if (!tab?.viewers.delete(viewer) || tab.viewers.size) return;
    clearTimeout(tab.resizeTimer);
    tab.resizeTimer = undefined;
    void this.syncScreencast(tab, false).catch(() => {});
  }

  private syncScreencast(tab: Tab, restart: boolean): Promise<void> {
    const operation = tab.streamWork.then(async () => {
      if (!this.hasTab(tab.info.tabId) || this.stopping) return;
      if (tab.casting && (restart || !tab.viewers.size)) {
        await this.send(tab, "Page.stopScreencast");
        tab.casting = false;
      }
      if (!tab.viewers.size || tab.casting) return;
      const { width, height, dpr, quality } = tab.viewport;
      await this.send(tab, "Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
      tab.emulatedDpr = dpr;
      if (!tab.viewers.size || this.stopping) return;
      await this.send(tab, "Page.startScreencast", {
        format: "jpeg", quality, maxWidth: Math.round(width * dpr), maxHeight: Math.round(height * dpr), everyNthFrame: 1,
      });
      tab.casting = true;
    });
    tab.streamWork = operation.catch(() => {});
    return operation;
  }

  async handleClientMessage(tabId: number, viewer: BrowserStreamViewer, msg: BrowserStreamClientMessage): Promise<void> {
    const tab = this.requireTab(tabId);
    if (!tab.viewers.has(viewer)) throw new Error("Subscribe to the browser tab first");
    switch (msg.type) {
      case "resize":
        tab.viewport = { ...tab.viewport, width: msg.width, height: msg.height, dpr: msg.dpr };
        if (!tab.resizeTimer) {
          tab.resizeTimer = setTimeout(() => {
            tab.resizeTimer = undefined;
            void this.syncScreencast(tab, true).catch((error) => {
              for (const client of tab.viewers) client.sendJson({ type: "error", message: error.message });
            });
          }, 75);
        }
        break;
      case "mouse": {
        const { type: _type, action, ...params } = msg;
        await this.send(tab, "Input.dispatchMouseEvent", {
          ...(action === "wheel" ? { deltaX: 0, deltaY: 0 } : {}), ...params, type: mouseTypes[action],
        });
        break;
      }
      case "key":
        await this.send(tab, "Input.dispatchKeyEvent", keyEvent(msg.action, msg.key, msg.code, msg.text, msg.keyCode, msg.modifiers));
        break;
      case "paste":
        await this.send(tab, "Input.insertText", { text: msg.text });
        break;
      case "navigate":
        await this.navigateTab({ tabId, url: msg.url });
        break;
      case "nav_action":
        await this.navigateTab({ tabId, action: msg.action });
        break;
      case "takeover":
        await this.updateTab({ tabId, paused: msg.paused });
        break;
      case "subscribe":
        throw new Error("Subscribe using the browser stream connection");
    }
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
    const takeoverVersion = tab.takeoverVersion;
    const timeoutMs = input.timeoutMs ?? 15_000;
    const check = () => {
      if (tab.info.paused || tab.takeoverVersion !== takeoverVersion) throw new BrowserError("Human takeover is active on this tab", "human_takeover");
      if (performance.now() - started >= timeoutMs) throw new BrowserError("Browser action timed out", "timeout");
    };
    check();
    const send: Command = (method, params) => {
      check();
      return this.send(tab, method, params);
    };
    const base = { requestId: input.requestId as BrowserActionResult["requestId"], tabId: tab.info.tabId };
    if (tab.info.agentActive) return { ...base, ok: false, error: "Another agent action is active on this tab" };
    tab.info.agentActive = true;
    this.meta(tab);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.performAction(tab, input.action, send, check),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new BrowserError("Browser action timed out", "timeout")), Math.max(0, timeoutMs - (performance.now() - started)));
        }),
      ]);
      check();
      return { ...base, ...result, ok: true, url: tab.info.url, title: tab.info.title, durationMs: performance.now() - started };
    } catch (error) {
      if (error instanceof BrowserError && error.code === "human_takeover") throw error;
      return { ...base, ok: false, error: error instanceof Error ? error.message : String(error), durationMs: performance.now() - started };
    } finally {
      clearTimeout(timer);
      tab.info.agentActive = false;
      this.meta(tab);
    }
  }

  private async performAction(tab: Tab, action: BrowserAction, send: Command, check: () => void): Promise<Partial<BrowserActionResult>> {
    const evaluate = <T>(expression: string) => this.evaluate<T>(tab, expression, send);
    const press = async (key: string, modifiers?: number) => {
      for (const event of keyChord(key, modifiers)) await send("Input.dispatchKeyEvent", event);
    };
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
        const { data } = await send<{ data: string }>("Page.captureScreenshot", agentScreenshotParams(metrics, action.fullPage, tab.emulatedDpr));
        return { screenshot: { mimeType: AGENT_SCREENSHOT.mimeType, base64: data } };
      }
    }
    return {};
  }
}
