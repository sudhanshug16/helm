/**
 * Runs agent `BrowserAction`s on Helm Desktop tabs with `playwright-core`,
 * connected over CDP to Helm's filtered loopback relay ({@link CdpRelay}).
 *
 * - Lazy: nothing starts until the first action; the connection is reused and
 *   re-established if it drops.
 * - Tabs are only exposed to Playwright once an agent acts on them.
 * - Snapshots use Playwright's AI ARIA snapshot (`[ref=eN]`, iframes and
 *   shadow DOM included); refs resolve with `aria-ref=` locators.
 * - Hidden views: Chromium (notably on macOS) drops synthesized CDP input and
 *   stops animation frames for hidden `WebContentsView`s, so pointer / key /
 *   text actions on a hidden tab run as DOM events through the same `aria-ref`
 *   locator (`locator.evaluate`), never through Playwright's input pipeline.
 * - JavaScript dialogs never hang a tab: they are tracked from the debugger's
 *   `Page.javascriptDialog*` events and answered with `{ kind: "dialog" }`.
 * - Never left attached: once no action has run for `idleDisconnectMs` every
 *   tab is withdrawn from Playwright (its `webContents.debugger` detached, so
 *   `Page` / `Runtime` / `Network` domains and auto-attach stop touching the
 *   user's page) and the client disconnects. `detachTab` / `detachAll` do the
 *   same immediately (Take Over, Stop all, a timed-out action). The next action
 *   reconnects and re-exposes its tab.
 */
import type { BrowserAction, BrowserActionResult } from "@helm/protocol";
import type { Browser, BrowserContext, Dialog, Locator, Page } from "playwright-core";
import { AGENT_SCREENSHOT, agentScreenshotParams, type ScreenshotMetrics } from "../../../packages/daemon/src/browser/agent-screenshot";
import { SNAPSHOT_SCRIPT } from "../../../packages/daemon/src/browser/aria-snapshot";
import {
  DOM_CLICK_BODY, DOM_HOVER_BODY, FOCUS_REF_BODY, TYPE_PREPARE_BODY, domPressScript, domSelectBody, domTypeFallbackBody,
} from "../../../packages/daemon/src/browser/action-scripts";
import { normalizeTabUrl } from "./browser-core";
import { CdpRelay, tabIdFromTargetId, type CdpRelayOptions, type RelayTab } from "./cdp-relay";
import { loadPlaywrightCore, type PlaywrightCore } from "./playwright-loader";
import { remapRefs } from "./ref-remap";

export interface DialogInfo {
  type: string;
  message: string;
  defaultValue?: string;
}

/** An action could not run because a JavaScript dialog blocks the page. */
export class DialogPendingError extends Error {
  constructor(readonly dialog: DialogInfo) {
    super(
      `A JavaScript ${dialog.type} dialog is open (${JSON.stringify(dialog.message.slice(0, 200))}) and blocks the page. ` +
      'Answer it first with { kind: "dialog", accept: true } or { kind: "dialog", accept: false }.',
    );
    this.name = "DialogPendingError";
  }
}

/** `playwright-core` could not be loaded (`permanent`) or could not connect to the relay. */
export class DriverUnavailableError extends Error {
  constructor(message: string, readonly permanent: boolean) {
    super(message);
    this.name = "DriverUnavailableError";
  }
}

export interface DriverActionOptions {
  /** Milliseconds left for this action. */
  timeoutMs: number;
  /** `false` when the tab's view is hidden (DOM-event fallbacks). */
  isVisible(): boolean;
  /** Throws when the action must stop (takeover, tab closed, timeout). */
  check(): void;
}

export interface PlaywrightDesktopDriverOptions {
  relay?: CdpRelay;
  relayOptions?: CdpRelayOptions;
  /** Loads `playwright-core` (default: vendored copy, then the workspace dependency). */
  load?: () => PlaywrightCore;
  connectTimeoutMs?: number;
  /**
   * Detach every tab and disconnect Playwright once no action has run for this long
   * (default {@link DEFAULT_IDLE_DISCONNECT_MS}; `0` disables).
   */
  idleDisconnectMs?: number;
  log?(message: string): void;
}

export const DEFAULT_IDLE_DISCONNECT_MS = 15_000;

/** Fold CDP modifier bits (Alt=1, Control=2, Meta=4, Shift=8) into a Playwright chord. */
export function playwrightChord(key: string, modifiers = 0): string {
  const names = (["Alt", "Control", "Meta", "Shift"] as const).filter((_, i) => modifiers & (1 << i));
  const parts = key === "+" ? [key] : key.split("+");
  const base = parts.pop() || "+";
  const present = parts.map((part) => (part === "Ctrl" ? "Control" : part === "Cmd" ? "Meta" : part));
  return [...present, ...names.filter((name) => !present.includes(name)), base].join("+");
}

/** A Node-side function wrapping an `el`-bound script body, so Playwright runs it via `callFunctionOn` (CSP-proof). */
const elementFn = (body: string) => new Function("el", body) as (el: Element) => unknown;

const STALE_REF = "Unknown ref. Take a fresh ARIA snapshot.";
const REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SNAPSHOT_CHARS = 400_000;
const PAGE_LOOKUP_MS = 5_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface TabState {
  page?: Page;
  /** Which ref scheme the last snapshot produced. */
  refMode: "aria" | "helm";
  /** The last snapshot the agent received, and the page it was taken from (its refs may outlive the connection). */
  agentSnapshot?: { text: string; url: string };
  /** The connection that issued the agent's refs is gone. */
  refsDetached?: boolean;
  /** Agent ref → ref in the current connection, once re-resolved. */
  refMap?: Map<string, string>;
  dialog?: DialogInfo;
  readonly dialogWaiters: Set<(dialog: DialogInfo) => void>;
}

export class PlaywrightDesktopDriver {
  readonly relay: CdpRelay;
  private browser?: Browser;
  private connecting?: Promise<Browser>;
  private disposed = false;
  private readonly states = new Map<number, TabState>();
  private readonly pageTabs = new WeakMap<Page, number>();
  private readonly pageDialogs = new WeakMap<Page, Dialog>();
  private readonly wiredPages = new WeakSet<Page>();
  /** Actions currently running (the idle detach waits for zero). */
  private inFlight = 0;
  private idleTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly opts: PlaywrightDesktopDriverOptions = {}) {
    const relayOptions = opts.relayOptions ?? {};
    this.relay = opts.relay ?? new CdpRelay({
      ...relayOptions,
      onTabEvent: (tabId, method, params, sessionId) => {
        relayOptions.onTabEvent?.(tabId, method, params, sessionId);
        this.onTabEvent(tabId, method, params, sessionId);
      },
    });
  }

  get connected(): boolean {
    return !!this.browser?.isConnected();
  }

  /** Actions currently running. */
  get activeActions(): number {
    return this.inFlight;
  }

  /* -------------------------------- tabs -------------------------------- */

  addTab(tab: RelayTab): void {
    this.relay.addTab(tab, { exposed: false });
  }

  removeTab(tabId: number): void {
    this.relay.removeTab(tabId);
    const state = this.states.get(tabId);
    this.states.delete(tabId);
    if (state?.page) this.pageTabs.delete(state.page);
  }

  /**
   * Withdraw one tab from Playwright right away (Take Over, a timed-out or aborted action): its page
   * closes on the Playwright side, any CDP command still pending on it rejects, and the relay detaches
   * the tab's debugger. The tab stays registered; the next action on it re-exposes it.
   */
  detachTab(tabId: number): void {
    const state = this.states.get(tabId);
    if (state) {
      if (state.page) {
        this.pageTabs.delete(state.page);
        this.pageDialogs.delete(state.page);
      }
      this.dropPage(state);
      state.dialog = undefined;
    }
    this.relay.unexposeTab(tabId);
  }

  /** Withdraw every tab and disconnect the Playwright client (Stop all, idle). Reconnects lazily. */
  async detachAll(): Promise<void> {
    this.clearIdleTimer();
    for (const tabId of new Set([...this.relay.exposedTabIds(), ...this.states.keys()])) this.detachTab(tabId);
    await this.disconnect();
  }

  updateTab(tabId: number): void {
    this.relay.updateTab(tabId);
  }

  /** The JavaScript dialog currently open on a tab (seen while Playwright drives it). */
  pendingDialog(tabId: number): DialogInfo | undefined {
    return this.states.get(tabId)?.dialog;
  }

  private state(tabId: number): TabState {
    let state = this.states.get(tabId);
    if (!state) {
      state = { refMode: "aria", dialogWaiters: new Set() };
      this.states.set(tabId, state);
    }
    return state;
  }

  private onTabEvent(tabId: number, method: string, params: Record<string, unknown>, sessionId?: string): void {
    if (sessionId) return;
    if (method === "Page.javascriptDialogOpening") {
      const state = this.state(tabId);
      const dialog: DialogInfo = {
        type: String(params.type ?? "alert"),
        message: String(params.message ?? ""),
        ...(params.type === "prompt" && typeof params.defaultPrompt === "string" ? { defaultValue: params.defaultPrompt } : {}),
      };
      state.dialog = dialog;
      for (const waiter of [...state.dialogWaiters]) waiter(dialog);
    } else if (method === "Page.javascriptDialogClosed") {
      const state = this.states.get(tabId);
      if (state) state.dialog = undefined;
    }
  }

  /* ----------------------------- connection ----------------------------- */

  private async connect(): Promise<Browser> {
    if (this.disposed) throw new Error("Browser automation is shutting down");
    if (this.browser?.isConnected()) return this.browser;
    this.connecting ??= (async () => {
      let pw: PlaywrightCore;
      try {
        pw = (this.opts.load ?? loadPlaywrightCore)();
      } catch (error) {
        throw new DriverUnavailableError(error instanceof Error ? error.message : String(error), true);
      }
      let browser: Browser;
      try {
        const url = await this.relay.start();
        // `noDefaults` (as Playwright's own extension relay uses) leaves Helm's viewport, UA and downloads alone;
        // `isLocal` marks the relay as same-host. Neither is in the public typings.
        const options = { noDefaults: true, isLocal: true, timeout: this.opts.connectTimeoutMs ?? 15_000, maxPageAttachTime: 5_000 };
        browser = await pw.chromium.connectOverCDP(url, options as never);
      } catch (error) {
        throw new DriverUnavailableError(`Playwright could not connect to the CDP relay: ${error instanceof Error ? error.message : String(error)}`, false);
      }
      browser.on("disconnected", () => {
        if (this.browser === browser) this.browser = undefined;
      });
      const context = browser.contexts()[0];
      if (!context) throw new Error("Playwright connected without a browser context");
      context.on("page", (page) => this.wirePage(page));
      for (const page of context.pages()) this.wirePage(page);
      if (this.disposed) {
        await browser.close().catch(() => {});
        throw new Error("Browser automation is shutting down");
      }
      this.browser = browser;
      this.opts.log?.("playwright connected to the Helm CDP relay");
      return browser;
    })().finally(() => {
      this.connecting = undefined;
    });
    return await this.connecting;
  }

  /** Track dialogs on every page right away (a page with no `dialog` listener would auto-dismiss them). */
  private wirePage(page: Page): void {
    if (this.wiredPages.has(page)) return;
    this.wiredPages.add(page);
    page.on("dialog", (dialog) => this.pageDialogs.set(page, dialog));
    page.on("close", () => {
      const tabId = this.pageTabs.get(page);
      const state = tabId === undefined ? undefined : this.states.get(tabId);
      if (state?.page === page) state.page = undefined;
    });
  }

  private dropPage(state: TabState): void {
    state.page = undefined;
    state.refsDetached = true;
    state.refMap = undefined;
  }

  private async disconnect(): Promise<void> {
    const browser = this.browser;
    this.browser = undefined;
    for (const state of this.states.values()) this.dropPage(state);
    await browser?.close().catch(() => {});
  }

  /* -------------------------------- idle -------------------------------- */

  private clearIdleTimer(): void {
    if (this.idleTimer === undefined) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private scheduleIdleDetach(): void {
    this.clearIdleTimer();
    const ms = this.opts.idleDisconnectMs ?? DEFAULT_IDLE_DISCONNECT_MS;
    if (!(ms > 0) || this.disposed) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.inFlight > 0 || this.disposed) return;
      if (!this.browser && this.relay.exposedTabIds().length === 0) return;
      this.opts.log?.(`browser automation idle for ${ms}ms; detaching from every tab`);
      void this.detachAll().catch(() => { /* best effort */ });
    }, ms);
    (this.idleTimer as { unref?(): void }).unref?.();
  }

  private async tabIdOf(context: BrowserContext, page: Page): Promise<number | undefined> {
    const known = this.pageTabs.get(page);
    if (known !== undefined) return known;
    const session = await context.newCDPSession(page);
    try {
      const { targetInfo } = (await session.send("Target.getTargetInfo" as never)) as { targetInfo: { targetId: string } };
      const tabId = tabIdFromTargetId(targetInfo?.targetId);
      if (tabId !== undefined) this.pageTabs.set(page, tabId);
      return tabId;
    } finally {
      await session.detach().catch(() => {});
    }
  }

  private async findPage(browser: Browser, tabId: number, deadline: number): Promise<Page | undefined> {
    const context = browser.contexts()[0];
    if (!context) return undefined;
    for (;;) {
      for (const page of context.pages()) {
        if (page.isClosed()) continue;
        let id: number | undefined;
        try { id = await this.tabIdOf(context, page); } catch { id = undefined; }
        if (id === tabId) return page;
      }
      if (Date.now() >= deadline || !browser.isConnected() || !this.relay.isExposed(tabId)) return undefined;
      await sleep(25);
    }
  }

  /** The Playwright `Page` for a Helm tab (exposing it to Playwright first). Reconnects once if it cannot be found. */
  async pageFor(tabId: number, timeoutMs = PAGE_LOOKUP_MS, check?: () => void): Promise<Page> {
    const state = this.state(tabId);
    if (state.page && !state.page.isClosed() && this.browser?.isConnected() && this.relay.isExposed(tabId)) return state.page;
    if (!this.relay.exposeTab(tabId)) throw new Error(`Tab ${tabId} is not registered with the browser driver`);
    for (let attempt = 0; attempt < 2; attempt++) {
      const browser = await this.connect();
      check?.();
      // Detached meanwhile (Take Over / Stop all): never re-expose behind the owner's back.
      if (!this.relay.isExposed(tabId)) throw new Error("Browser automation on this tab was stopped");
      const page = await this.findPage(browser, tabId, Date.now() + Math.max(500, Math.min(timeoutMs, PAGE_LOOKUP_MS)));
      if (page) {
        this.wirePage(page);
        state.page = page;
        return page;
      }
      if (attempt === 0) {
        this.opts.log?.(`playwright page for tab ${tabId} not found; reconnecting`);
        await this.disconnect();
      }
    }
    throw new Error(`Tab ${tabId} is not reachable by browser automation`);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    await this.connecting?.catch(() => {});
    await this.disconnect();
    await this.relay.stop();
    this.states.clear();
  }

  /* ------------------------------- actions ------------------------------ */

  async runAction(tabId: number, action: BrowserAction, opts: DriverActionOptions): Promise<Partial<BrowserActionResult>> {
    this.inFlight++;
    this.clearIdleTimer();
    try {
      return await this.runTracked(tabId, action, opts);
    } finally {
      this.inFlight--;
      if (this.inFlight === 0) this.scheduleIdleDetach();
    }
  }

  private async runTracked(tabId: number, action: BrowserAction, opts: DriverActionOptions): Promise<Partial<BrowserActionResult>> {
    const started = Date.now();
    const remaining = () => Math.max(1, opts.timeoutMs - (Date.now() - started));
    const page = await this.pageFor(tabId, remaining(), opts.check);
    opts.check();
    const state = this.state(tabId);
    if (action.kind === "dialog") return await this.answerDialog(page, state, action);
    if (state.dialog) throw new DialogPendingError(state.dialog);

    let stopWaiting = () => {};
    const dialogOpened = new Promise<{ dialog: DialogInfo }>((resolve) => {
      const waiter = (dialog: DialogInfo) => resolve({ dialog });
      state.dialogWaiters.add(waiter);
      stopWaiting = () => state.dialogWaiters.delete(waiter);
    });
    const work = this.perform(page, state, action, opts, remaining);
    work.catch(() => { /* superseded by a dialog */ });
    try {
      const result = await Promise.race([work, dialogOpened]);
      return state.dialog && !result.dialog ? { ...result, dialog: state.dialog } : result;
    } finally {
      stopWaiting();
    }
  }

  private async answerDialog(page: Page, state: TabState, action: Extract<BrowserAction, { kind: "dialog" }>): Promise<Partial<BrowserActionResult>> {
    if (!state.dialog) throw new Error("No JavaScript dialog is open on this tab");
    const dialog = this.pageDialogs.get(page);
    this.pageDialogs.delete(page);
    if (dialog) {
      if (action.accept) await dialog.accept(action.promptText);
      else await dialog.dismiss();
    } else {
      const session = await page.context().newCDPSession(page);
      try {
        await session.send("Page.handleJavaScriptDialog", {
          accept: action.accept, ...(action.promptText !== undefined && { promptText: action.promptText }),
        });
      } finally {
        await session.detach().catch(() => {});
      }
    }
    state.dialog = undefined;
    return {};
  }

  /** After a detach (idle, Take Over), carry the agent's refs over to this connection where the element is certain. */
  private async recoverRefs(page: Page, state: TabState): Promise<void> {
    const last = state.agentSnapshot;
    const same = last && last.url === page.url();
    const now = same ? await this.snapshot(page, state, PAGE_LOOKUP_MS) : "";
    state.refMap = same && state.refMode === "aria" ? remapRefs(last.text, now) : new Map();
    state.refsDetached = false;
  }

  /** Resolve a snapshot ref, failing fast (instead of waiting out the timeout) when it is stale. */
  private async locator(page: Page, state: TabState, ref: string): Promise<Locator> {
    if (!REF_PATTERN.test(ref)) throw new Error(STALE_REF);
    // `data-helm-ref` attributes live in the page and survive a reconnect; Playwright's own refs do not.
    if (state.refMode === "aria" && state.refsDetached) await this.recoverRefs(page, state);
    const current = state.refMap ? state.refMap.get(ref) : ref;
    if (!current) throw new Error(STALE_REF);
    const locator = state.refMode === "helm" ? page.locator(`[data-helm-ref="${ref}"]`) : page.locator(`aria-ref=${current}`);
    let count = 0;
    try { count = await locator.count(); } catch { count = 0; }
    if (count === 0) throw new Error(STALE_REF);
    return locator;
  }

  private async perform(
    page: Page, state: TabState, action: BrowserAction, opts: DriverActionOptions, remaining: () => number,
  ): Promise<Partial<BrowserActionResult>> {
    const hidden = opts.isVisible() === false;
    const timeout = () => remaining();
    const onElement = async (ref: string, body: string) =>
      (await this.locator(page, state, ref)).evaluate(elementFn(body), undefined, { timeout: timeout() });
    try {
      switch (action.kind) {
        case "snapshot_aria": {
          const text = await this.snapshot(page, state, timeout());
          state.agentSnapshot = { text, url: page.url() };
          state.refsDetached = false;
          state.refMap = undefined;
          return { ariaSnapshot: text };
        }
        case "click":
          if (hidden) await onElement(action.ref, DOM_CLICK_BODY);
          else await (await this.locator(page, state, action.ref)).click({ timeout: timeout() });
          return {};
        case "hover":
          if (hidden) await onElement(action.ref, DOM_HOVER_BODY);
          else await (await this.locator(page, state, action.ref)).hover({ timeout: timeout() });
          return {};
        case "type": {
          if (hidden) {
            await onElement(action.ref, `${TYPE_PREPARE_BODY}\n${domTypeFallbackBody(action.text)}`);
            if (action.submit) await onElement(action.ref, `return ${domPressScript("Enter")};`);
            return {};
          }
          const locator = await this.locator(page, state, action.ref);
          const tag = await locator.evaluate((el) => el.tagName, undefined, { timeout: timeout() });
          if (tag === "SELECT") throw new Error('Element is a <select> dropdown. Use action kind "select" instead of "type".');
          await locator.fill(action.text, { timeout: timeout() });
          if (action.submit) await locator.press("Enter", { timeout: timeout() });
          return {};
        }
        case "select":
          // In-page matcher (exact value → exact label → case-insensitive) that lists the options on a miss,
          // instead of `selectOption` waiting out the timeout on "Cancelled" vs "Canceled".
          await onElement(action.ref, domSelectBody(action.value));
          return {};
        case "press": {
          const chord = playwrightChord(action.key, action.modifiers);
          if (hidden) {
            if (action.ref) await onElement(action.ref, `${FOCUS_REF_BODY}\nreturn ${domPressScript(action.key, action.modifiers)};`);
            else await page.evaluate(domPressScript(action.key, action.modifiers));
          } else if (action.ref) {
            await (await this.locator(page, state, action.ref)).press(chord, { timeout: timeout() });
          } else {
            await page.keyboard.press(chord);
          }
          return {};
        }
        case "scroll": {
          const x = action.direction === "left" ? -action.amount : action.direction === "right" ? action.amount : 0;
          const y = action.direction === "up" ? -action.amount : action.direction === "down" ? action.amount : 0;
          await page.evaluate(`window.scrollBy(${x}, ${y})`);
          return {};
        }
        case "wait":
          if (!action.text) {
            await sleep(Math.min(action.ms ?? 500, timeout()));
            return {};
          }
          await this.waitForText(page, action.text, Math.min(action.ms ?? Infinity, timeout()), hidden, opts);
          return {};
        case "navigate": {
          const url = normalizeTabUrl(action.url);
          if (!url) throw new Error("Only http(s) URLs without credentials can be opened");
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeout() });
          return {};
        }
        case "go_back":
        case "go_forward": {
          const before = page.url();
          // Back/forward-cache restores never fire `domcontentloaded`: wait for the commit, then for the DOM.
          const options = { waitUntil: "commit" as const, timeout: timeout() };
          const response = action.kind === "go_back" ? await page.goBack(options) : await page.goForward(options);
          if (!response && page.url() === before) throw new Error(action.kind === "go_back" ? "No previous page" : "No next page");
          await this.waitForDom(page, Date.now() + timeout(), opts);
          return {};
        }
        case "reload":
          await page.reload({ waitUntil: "domcontentloaded", timeout: timeout() });
          return {};
        case "screenshot":
          return { screenshot: { mimeType: AGENT_SCREENSHOT.mimeType, base64: await this.screenshot(page, action.fullPage, hidden, timeout()) } };
        case "dialog":
          throw new Error("unreachable");
      }
    } catch (error) {
      throw friendlyError(error);
    }
  }

  private async snapshot(page: Page, state: TabState, timeout: number): Promise<string> {
    let snapshot: string | undefined;
    try {
      snapshot = await page.ariaSnapshot({ mode: "ai", timeout });
      state.refMode = "aria";
    } catch (error) {
      const legacy = (page as unknown as { _snapshotForAI?(o?: unknown): Promise<string | { full: string }> })._snapshotForAI;
      if (!/\bmode\b|unexpected|not a function|unknown option/i.test(String(error))) throw error;
      if (typeof legacy === "function") {
        const result = await legacy.call(page, { timeout });
        snapshot = typeof result === "string" ? result : result.full;
        state.refMode = "aria";
      } else {
        snapshot = await page.evaluate<string>(SNAPSHOT_SCRIPT);
        state.refMode = "helm";
      }
    }
    return snapshot.length > MAX_SNAPSHOT_CHARS ? `${snapshot.slice(0, MAX_SNAPSHOT_CHARS)}\n…` : snapshot;
  }

  private async waitForDom(page: Page, deadline: number, opts: DriverActionOptions): Promise<void> {
    while ((await page.evaluate<string>("document.readyState")) === "loading") {
      if (Date.now() >= deadline) throw new Error("Timed out waiting for the page to load");
      await sleep(50);
      opts.check();
    }
  }

  private async waitForText(page: Page, text: string, timeout: number, hidden: boolean, opts: DriverActionOptions): Promise<void> {
    if (!hidden) {
      try {
        await page.getByText(text).first().waitFor({ state: "visible", timeout });
      } catch (error) {
        if (/timeout/i.test(String(error))) throw new Error("Timed out waiting for browser text");
        throw error;
      }
      return;
    }
    // Hidden views get no animation frames: poll the DOM directly.
    const deadline = Date.now() + timeout;
    const expression = `document.body?.innerText.includes(${JSON.stringify(text)}) ?? false`;
    while (!(await page.evaluate<boolean>(expression))) {
      if (Date.now() >= deadline) throw new Error("Timed out waiting for browser text");
      await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
      opts.check();
    }
  }

  private async screenshot(page: Page, fullPage: boolean, hidden: boolean, timeout: number): Promise<string> {
    const session = await page.context().newCDPSession(page);
    try {
      const metrics = (await session.send("Page.getLayoutMetrics")) as ScreenshotMetrics;
      // Playwright's screenshotter waits for animation frames, which hidden views never produce, and
      // clips the wrong part of a page whose zoom is not 100%.
      if (!hidden && (metrics.cssVisualViewport.zoom ?? 1) === 1) {
        const { format: type, quality } = AGENT_SCREENSHOT;
        return (await page.screenshot({ type, quality, scale: "css", fullPage, timeout })).toString("base64");
      }
      const { data } = (await session.send("Page.captureScreenshot", agentScreenshotParams(metrics, fullPage))) as { data: string };
      return data;
    } finally {
      await session.detach().catch(() => {});
    }
  }
}

/**
 * Trim Playwright's API prefix (`locator.click:`), in-page stack frames and call logs, and point stale
 * refs at a fresh snapshot.
 */
export function friendlyError(error: unknown): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const lines = raw.split("\nCall log:", 1)[0]!.split("\n").filter((line) => !/^\s+at\s/.test(line));
  const message = lines.join("\n").trim()
    .replace(/^(?:(?:locator|page|frame|elementHandle|keyboard)\.)?[A-Za-z]+:\s+/, "")
    .replace(/^Error:\s+/, "");
  if (/aria-ref/i.test(message) && /not found|stale|no element|unknown|did not match|resolved to 0/i.test(message)) {
    return new Error(`${STALE_REF} (${message.split("\n", 1)[0]})`);
  }
  const out = new Error(message || raw);
  if (error instanceof Error) out.name = error.name;
  return out;
}
