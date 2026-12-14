/**
 * Pure (Electron-free) pieces of Helm Desktop's embedded browser, so unit tests
 * run without a display:
 *
 * - User-Agent scrubbing and URL / popup policy for `WebContentsView` tabs.
 * - A CDP action runner (`runBrowserAction`) over an injectable debugger, with a
 *   method allowlist that never includes cookie / storage reads.
 * - `PodBridge`: the `ChromeExtMessage` client that hands every Helm tab to
 *   helmd's extension hub (`/ws/chrome-ext`) so agents can drive them.
 */
import {
  BrowserActionRequest,
  CHROME_EXT_PROTOCOL_VERSION,
  ChromeExtMessage,
  HELM_DESKTOP_BROWSER,
  type BrowserAction,
  type BrowserActionResult,
  type BrowserTabInfo,
  type PodBrowserTab,
} from "@helm/protocol";
import type { Referrer } from "electron";
import { SNAPSHOT_SCRIPT } from "../../../packages/daemon/src/browser/aria-snapshot";
import {
  CLICK_POINT_BODY, DOM_CLICK_BODY, DOM_HOVER_BODY, FOCUS_REF_BODY, TYPE_PREPARE_BODY, domPressScript, domSelectBody, domTypeFallbackBody, findRef,
} from "../../../packages/daemon/src/browser/action-scripts";
import { keyChord } from "../../../packages/daemon/src/browser/cdp-input";

/* ------------------------------------------------------------------------ */
/* User-Agent, URLs, popups                                                  */
/* ------------------------------------------------------------------------ */

/** Drop the `Electron/x` and app (`Helm/x`, `@helm/desktop/x`) tokens so sites see a standard Chrome UA. */
export function scrubUserAgent(ua: string): string {
  return ua
    .replace(/\s+(?:Electron|Helm|helm-desktop|@helm\/desktop)\/\S+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/* ------------------------------------------------------------------------ */
/* Google sign-in identity                                                   */
/* ------------------------------------------------------------------------ */

/**
 * The two User-Agents a Helm tab can present:
 *
 * - `chrome`: the scrubbed, Chrome-shaped UA every site sees (Gmail, Meet, Docs, Slack, GitHub...).
 * - `signIn`: Electron's own, unmodified UA, used only on Google's sign-in hosts.
 *
 * Why: Google's sign-in risk check (`GlifWebSignIn`) cross-checks the UA against what the page can
 * see. A Chrome UA from Electron is a contradiction it rejects ("This browser or app may not be
 * secure"): `navigator.userAgentData.brands` lists only `Chromium` (Electron cannot add the
 * `Google Chrome` brand), and `window.chrome` is empty. An honest Electron UA, header and JS
 * alike, gets Google's embedded-browser sign-in flow (`WebLiteSignIn`), which accepts it.
 * Client hints are never rewritten, so `Sec-CH-UA*` always matches `navigator.userAgentData`.
 */
export interface BrowserIdentity {
  chrome: string;
  signIn: string;
}

/** Google account hosts that run the sign-in risk check (and its cookie-setting hops). */
const GOOGLE_SIGN_IN_HOST = /^accounts\.(?:google\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})|youtube\.com)$/i;

/** True for `https://accounts.google.com/...` (and `accounts.google.<cctld>`, `accounts.youtube.com`). Never for Gmail/Docs/Meet. */
export function isGoogleSignInUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && GOOGLE_SIGN_IN_HOST.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Both identities from the process's native UA (`app.userAgentFallback` read before it is scrubbed).
 * If the native UA was already scrubbed, rebuild Electron's shape: `... Chrome/x Electron/y Safari/537.36`.
 */
export function browserIdentity(nativeUa: string, electronVersion: string): BrowserIdentity {
  const chrome = scrubUserAgent(nativeUa);
  if (/\bElectron\/\S+/.test(nativeUa)) return { chrome, signIn: nativeUa };
  const signIn = /\sSafari\/\S+$/.test(chrome)
    ? chrome.replace(/(\sSafari\/\S+)$/, ` Electron/${electronVersion}$1`)
    : `${chrome} Electron/${electronVersion}`;
  return { chrome, signIn };
}

/** The User-Agent a top-level document at `url` should present. */
export function userAgentForUrl(url: string, identity: BrowserIdentity): string {
  return isGoogleSignInUrl(url) ? identity.signIn : identity.chrome;
}

/**
 * `User-Agent` header for a request, or undefined to keep Chromium's own header. Only main-frame
 * navigations are pinned by URL (their document's JS UA is switched to match by
 * `attachSignInIdentity`). Every other request already carries its tab's current UA, which is
 * exactly what that page's `navigator.userAgent` reports.
 */
export function requestUserAgent(details: { url: string; resourceType: string }, identity: BrowserIdentity): string | undefined {
  return details.resourceType === "mainFrame" ? userAgentForUrl(details.url, identity) : undefined;
}

/** The slice of Electron's `WebContents` that `attachSignInIdentity` drives (injectable in tests). */
export interface IdentityContents {
  getUserAgent(): string;
  setUserAgent(userAgent: string): void;
  getURL(): string;
  isDestroyed(): boolean;
  loadURL(url: string, options?: { userAgent?: string; httpReferrer?: string | Referrer }): Promise<void>;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

/** What Helm knows about a `window.open` popup from `did-create-window`. */
export interface PopupIdentityOptions {
  /** The URL the popup was opened with (`""` / `about:blank` for a blank popup a script or form fills later). */
  url?: string;
  /** The opener's referrer for the popup's first load (kept when that load is re-issued). */
  referrer?: Referrer;
  /** The popup was opened by a form POST (`<form target=_blank>`). */
  hasPostBody?: boolean;
}

interface NavigationDetails {
  url: string;
  isMainFrame?: boolean;
  isSameDocument?: boolean;
  preventDefault(): void;
}

/**
 * Keep one webContents' HTTP `User-Agent` and JS `navigator.userAgent` in lockstep with the
 * identity its top-level URL needs (verified on Electron 45 / Chromium 156):
 *
 * - `did-start-navigation`: switch the UA before the new document commits. This covers typed URLs,
 *   links, form POSTs (body kept) and history navigation, and the new page's JS sees the new UA.
 *   It only reaches documents of a webContents whose history came from `loadURL()` (Electron marks
 *   those entries "overriding UA" and renderer-initiated navigations inherit that). Helm tabs always do.
 * - `will-redirect` across identities (e.g. `slack.com/oauth/google` 302 to `accounts.google.com`,
 *   or the sign-in redirect back to the app): the redirect target's document would keep the old JS
 *   UA, and switching the UA mid-redirect crashes Electron. So cancel the redirect and re-issue it as
 *   a GET with the right UA. Cookies set by the 302 are already stored at that point.
 * - `popup`: a `window.open` popup was never `loadURL`ed, so its documents ignore `setUserAgent`. Its
 *   first web navigation is re-issued from `will-navigate` with `loadURL({ userAgent })`, which puts
 *   it on the same footing as a tab. That must happen before it commits a page: re-issuing later
 *   drops `window.opener`, which OAuth popups (Google Identity Services, Firebase `signInWithPopup`)
 *   need to hand the result back. A re-issue is a GET, so it is forced only for `window.open(url)`
 *   (always a GET). Blank popups that a form POSTs into, and POST-opened popups, are re-issued only
 *   when they must switch to the sign-in UA.
 */
export function attachSignInIdentity(
  contents: IdentityContents,
  identity: BrowserIdentity,
  opts: { popup?: PopupIdentityOptions | boolean; defer?: (fn: () => void) => void } = {},
): void {
  const defer = opts.defer ?? ((fn: () => void) => { setTimeout(fn, 0); });
  const popup = opts.popup === true ? {} : opts.popup || undefined;
  const forceFirstReissue = !!popup && /^https?:/i.test(popup.url ?? "") && !popup.hasPostBody;
  // Whether `setUserAgent` reaches this webContents' documents (see above): tabs yes, popups once re-issued.
  let overriding = !popup;
  const effectiveUserAgent = () => (overriding ? contents.getUserAgent() : identity.chrome);
  const currentReferrer = () => {
    const url = contents.getURL();
    return /^https?:/i.test(url) ? url : undefined;
  };
  const reissue = (details: NavigationDetails, userAgent: string, referrer: string | Referrer | undefined) => {
    details.preventDefault();
    overriding = true;
    defer(() => {
      if (contents.isDestroyed()) return;
      void contents.loadURL(details.url, { userAgent, ...(referrer ? { httpReferrer: referrer } : {}) })
        .catch(() => { /* navigation errors surface as page state */ });
    });
  };
  contents.on("did-start-navigation", (details: NavigationDetails) => {
    if (!overriding || !details.isMainFrame || details.isSameDocument || contents.isDestroyed()) return;
    const userAgent = userAgentForUrl(details.url, identity);
    if (contents.getUserAgent() !== userAgent) contents.setUserAgent(userAgent);
  });
  contents.on("will-redirect", (details: NavigationDetails) => {
    if (details.isMainFrame === false || contents.isDestroyed()) return;
    const userAgent = userAgentForUrl(details.url, identity);
    if (effectiveUserAgent() !== userAgent) reissue(details, userAgent, currentReferrer());
  });
  if (popup) {
    contents.on("will-navigate", (details: NavigationDetails) => {
      if (overriding || details.isMainFrame === false || details.isSameDocument || contents.isDestroyed()) return;
      if (!/^https?:/i.test(details.url)) return;
      const userAgent = userAgentForUrl(details.url, identity);
      if (!forceFirstReissue && userAgent === identity.chrome) return;
      const referrer = popup.referrer?.url && popup.referrer.policy !== "no-referrer" ? popup.referrer : currentReferrer();
      reissue(details, userAgent, referrer);
    });
  }
}

/** URL a Helm tab may load: http(s) without embedded credentials, or `about:blank`. Undefined otherwise. */
export function normalizeTabUrl(input: string | undefined): string | undefined {
  const value = input?.trim();
  if (!value) return undefined;
  if (value === "about:blank") return value;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || !url.hostname) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

/** `http(s)://pod:port` → `ws(s)://pod:port/ws/chrome-ext` (helmd's extension hub). */
export function bridgeUrl(origin: string): string {
  const url = new URL(origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/ws/chrome-ext`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "[::1]" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

const AUTH_HOSTS = [
  /(^|\.)accounts\.google\.com$/, /(^|\.)login\.microsoftonline\.com$/, /(^|\.)login\.live\.com$/, /(^|\.)appleid\.apple\.com$/,
  /(^|\.)okta\.com$/, /(^|\.)auth0\.com$/, /(^|\.)onelogin\.com$/, /(^|\.)duosecurity\.com$/,
];
const AUTH_PATH = /\/(?:oauth2?|sso|saml2?|signin|sign_in|login|authorize|auth)(?:\/|$|\?)/i;

/**
 * `window.open` from a tab: OAuth / SSO popups (and any explicit `new-window`
 * request) open as a real popup window sharing the tab's session, so the
 * opener handshake (`window.opener.postMessage`) keeps working. Plain
 * `target=_blank` links open as Helm tabs instead.
 */
export function windowOpenKind(details: { url: string; disposition: string; features?: string }): "popup" | "tab" | "deny" {
  let url: URL;
  try { url = new URL(details.url); } catch { return details.url === "about:blank" || details.url === "" ? "popup" : "deny"; }
  if (url.protocol === "about:") return "popup";
  if (url.protocol !== "http:" && url.protocol !== "https:") return "deny";
  if (details.disposition === "new-window") return "popup";
  if (details.features && /\b(?:width|height|popup)\b/i.test(details.features)) return "popup";
  if (AUTH_HOSTS.some((re) => re.test(url.hostname)) || AUTH_PATH.test(url.pathname)) return "popup";
  return "tab";
}

/* ------------------------------------------------------------------------ */
/* CDP action runner                                                         */
/* ------------------------------------------------------------------------ */

/**
 * Every CDP method the agent bridge may send. Deliberately excludes
 * `Network.getCookies` / `Network.getAllCookies` / `Storage.getCookies` and any
 * other cookie or storage read: agents drive the page, they never lift sessions.
 */
export const ALLOWED_CDP_METHODS: ReadonlySet<string> = new Set([
  "Runtime.evaluate",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Page.navigate",
  "Page.reload",
  "Page.getNavigationHistory",
  "Page.navigateToHistoryEntry",
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "Page.handleJavaScriptDialog",
]);

/** The subset of Electron's `webContents.debugger` the runner uses (injectable in tests). */
export interface CdpDebugger {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export type CdpSend = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

/** Attach (CDP 1.3) on first use and refuse any method outside {@link ALLOWED_CDP_METHODS}. */
export function guardedCdp(target: CdpDebugger): CdpSend {
  return async <T>(method: string, params?: Record<string, unknown>) => {
    if (!ALLOWED_CDP_METHODS.has(method)) throw new Error(`CDP method ${method} is not permitted`);
    if (!target.isAttached()) target.attach("1.3");
    return (await target.sendCommand(method, params)) as T;
  };
}

export class TakeoverError extends Error {
  constructor(message = "Human takeover is active on this tab") {
    super(message);
    this.name = "TakeoverError";
  }
}

export interface ActionContext {
  send: CdpSend;
  /** Throws (e.g. {@link TakeoverError}) when the action must stop. */
  check(): void;
  sleep(ms: number): Promise<void>;
  /** Resolves once the page finished loading (or the deadline passed). */
  waitForLoad?(): Promise<void>;
  /**
   * Whether the tab's view is on screen. Chromium drops synthesized CDP mouse
   * input on hidden views, so `false` switches click/type/press to DOM events.
   */
  isVisible?(): boolean;
}

async function evaluate<T>(ctx: ActionContext, expression: string): Promise<T> {
  const reply = await ctx.send<{ result?: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
    "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true },
  );
  if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
  return reply.result?.value as T;
}

async function historyStep(ctx: ActionContext, delta: -1 | 1) {
  const { currentIndex, entries } = await ctx.send<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory");
  const entry = entries[currentIndex + delta];
  if (!entry) throw new Error(delta < 0 ? "No previous page" : "No next page");
  await ctx.send("Page.navigateToHistoryEntry", { entryId: entry.id });
}

/** Port of helmd's CDP `performAction` (same ref-tagging snapshot script), run over Electron's debugger. */
export async function runBrowserAction(ctx: ActionContext, action: BrowserAction): Promise<Partial<BrowserActionResult>> {
  const hidden = ctx.isVisible?.() === false;
  const press = async (key: string, modifiers?: number) => {
    if (hidden) {
      await evaluate(ctx, domPressScript(key, modifiers));
      return;
    }
    for (const event of keyChord(key, modifiers)) await ctx.send("Input.dispatchKeyEvent", event);
  };
  switch (action.kind) {
    case "snapshot_aria":
      return { ariaSnapshot: await evaluate<string>(ctx, SNAPSHOT_SCRIPT) };
    case "click": {
      if (hidden) {
        await evaluate(ctx, findRef(action.ref, DOM_CLICK_BODY));
        return {};
      }
      const point = await evaluate<{ x: number; y: number }>(ctx, findRef(action.ref, CLICK_POINT_BODY));
      const button = { ...point, button: "left", clickCount: 1 };
      await ctx.send("Input.dispatchMouseEvent", { ...point, type: "mouseMoved", button: "none", buttons: 0 });
      await ctx.send("Input.dispatchMouseEvent", { ...button, type: "mousePressed", buttons: 1 });
      await ctx.send("Input.dispatchMouseEvent", { ...button, type: "mouseReleased", buttons: 0 });
      return {};
    }
    case "hover": {
      if (hidden) {
        await evaluate(ctx, findRef(action.ref, DOM_HOVER_BODY));
        return {};
      }
      const point = await evaluate<{ x: number; y: number }>(ctx, findRef(action.ref, CLICK_POINT_BODY));
      await ctx.send("Input.dispatchMouseEvent", { ...point, type: "mouseMoved", button: "none", buttons: 0 });
      return {};
    }
    case "dialog":
      try {
        await ctx.send("Page.handleJavaScriptDialog", { accept: action.accept, ...(action.promptText !== undefined && { promptText: action.promptText }) });
      } catch (error) {
        throw new Error(`No JavaScript dialog is open on this tab (${error instanceof Error ? error.message : String(error)})`);
      }
      return {};
    case "type":
      await evaluate(ctx, findRef(action.ref, TYPE_PREPARE_BODY));
      if (action.text) {
        await ctx.send("Input.insertText", { text: action.text });
        if (hidden) await evaluate(ctx, findRef(action.ref, domTypeFallbackBody(action.text)));
      } else if (hidden) {
        await evaluate(ctx, findRef(action.ref, domTypeFallbackBody("")));
      } else {
        await press("Backspace");
      }
      if (action.submit) await press("Enter");
      return {};
    case "select":
      await evaluate(ctx, findRef(action.ref, domSelectBody(action.value)));
      return {};
    case "press":
      if (action.ref) await evaluate(ctx, findRef(action.ref, FOCUS_REF_BODY));
      await press(action.key, action.modifiers);
      return {};
    case "scroll": {
      const x = action.direction === "left" ? -action.amount : action.direction === "right" ? action.amount : 0;
      const y = action.direction === "up" ? -action.amount : action.direction === "down" ? action.amount : 0;
      await evaluate(ctx, `window.scrollBy(${x}, ${y})`);
      return {};
    }
    case "wait":
      if (action.text) {
        const deadline = action.ms ? Date.now() + action.ms : Infinity;
        while (!(await evaluate<boolean>(ctx, `document.body?.innerText.includes(${JSON.stringify(action.text)}) ?? false`))) {
          if (Date.now() >= deadline) throw new Error("Timed out waiting for browser text");
          await ctx.sleep(Math.min(100, deadline - Date.now()));
          ctx.check();
        }
      } else {
        await ctx.sleep(action.ms ?? 500);
      }
      return {};
    case "navigate": {
      const url = normalizeTabUrl(action.url);
      if (!url) throw new Error("Only http(s) URLs without credentials can be opened");
      const { errorText } = await ctx.send<{ errorText?: string }>("Page.navigate", { url });
      if (errorText) throw new Error(errorText);
      await ctx.waitForLoad?.();
      return {};
    }
    case "go_back":
      await historyStep(ctx, -1);
      await ctx.waitForLoad?.();
      return {};
    case "go_forward":
      await historyStep(ctx, 1);
      await ctx.waitForLoad?.();
      return {};
    case "reload":
      await ctx.send("Page.reload");
      await ctx.waitForLoad?.();
      return {};
    case "screenshot": {
      const metrics = action.fullPage
        ? await ctx.send<{ cssContentSize: { width: number; height: number } }>("Page.getLayoutMetrics")
        : undefined;
      const { data } = await ctx.send<{ data: string }>("Page.captureScreenshot", {
        format: "png", captureBeyondViewport: action.fullPage,
        ...(metrics && { clip: { x: 0, y: 0, width: metrics.cssContentSize.width, height: metrics.cssContentSize.height, scale: 1 } }),
      });
      return { screenshot: { mimeType: "image/png", base64: data } };
    }
  }
}

/* ------------------------------------------------------------------------ */
/* helmd bridge (ChromeExtMessage client)                                    */
/* ------------------------------------------------------------------------ */

export const BRIDGE_BROWSER = HELM_DESKTOP_BROWSER;
export const BRIDGE_PROFILE_LABEL = "Helm Desktop";

/** helmd `open_tab`: a URL, or a Web App (`newTab` for a fresh sub-tab of it). Background unless `activate`. */
export interface BridgeOpenTabInput {
  url?: string;
  appId?: string;
  newTab?: boolean;
  activate: boolean;
}

/** What the bridge needs from the tab host (the Electron browser manager, or a test fake). */
export interface BridgeHost {
  tabs(): PodBrowserTab[];
  /** Run one agent action on a live tab; the host flips `agentActive` and honours `paused`. */
  runAction(request: BrowserActionRequest): Promise<BrowserActionResult>;
  /** helmd asked for (or released) a human takeover on a tab. */
  setPaused(tabId: number, paused: boolean): void;
  /** Emergency stop from helmd: cancel in-flight actions. */
  stopAll(reason?: string): void;
  /** Open a tab for an agent (without stealing focus unless `activate`). Hosts without it refuse `open_tab`. */
  openTab?(input: BridgeOpenTabInput): PodBrowserTab | Promise<PodBrowserTab>;
  /** Close a tab an agent opened; throws for any other tab. Hosts without it refuse `close_tab`. */
  closeTab?(tabId: number): void | Promise<void>;
}

/** Minimal WebSocket surface (the WHATWG `WebSocket` satisfies it). */
export interface BridgeSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type BridgeStatus = { state: "idle" | "connecting" | "connected" | "auth_failed" | "disconnected"; origin?: string; error?: string };

export interface PodBridgeOptions {
  host: BridgeHost;
  createSocket(url: string): BridgeSocket;
  version: string;
  onStatus?(status: BridgeStatus): void;
  /** Reconnect backoff (ms) for attempt n (1-based). */
  backoff?(attempt: number): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

const OPEN = 1;

export const defaultBackoff = (attempt: number) => Math.min(30_000, 500 * 2 ** Math.min(attempt - 1, 6));

/** One Helm tab as the hub sees it. */
export function tabInfo(tab: PodBrowserTab, delegated = true): BrowserTabInfo {
  return {
    tabId: tab.tabId, windowId: 1, url: tab.url || "about:blank", title: tab.title || tab.url || "New tab",
    ...(tab.favIconUrl && { favIconUrl: tab.favIconUrl }), active: tab.active, delegated,
  };
}

/**
 * Speaks `ChromeExtMessage` to helmd as a "browser extension" whose tabs are
 * Helm Desktop's `WebContentsView`s. Every tab is delegated automatically
 * (they live inside Helm); helmd `revoke_tab` / `stop_all` withdraw a tab until
 * the owner resumes it.
 */
export class PodBridge {
  private socket?: BridgeSocket;
  private target?: { origin: string; token: string };
  private authed = false;
  private attempt = 0;
  private timer: unknown;
  private stopped = true;
  private readonly sent = new Map<number, { url: string; title: string; active: boolean; paused: boolean }>();
  /** Tabs helmd released (`revoke_tab` / `stop_all`): not re-delegated until resumed or reopened. */
  private readonly revoked = new Set<number>();
  status: BridgeStatus = { state: "idle" };

  constructor(private readonly opts: PodBridgeOptions) {}

  /** (Re)connect to a pod. Same origin + token while connected is a no-op. */
  connect(origin: string, token: string): void {
    if (this.target?.origin === origin && this.target.token === token && !this.stopped && this.status.state !== "auth_failed") return;
    this.disconnect();
    this.target = { origin, token };
    this.stopped = false;
    this.attempt = 0;
    this.open();
  }

  disconnect(): void {
    this.stopped = true;
    this.clearRetry();
    const socket = this.socket;
    this.socket = undefined;
    this.authed = false;
    this.sent.clear();
    if (socket) {
      socket.onclose = null;
      socket.onmessage = null;
      try { socket.close(1000, "Helm Desktop disconnected"); } catch { /* already closed */ }
    }
    this.setStatus({ state: "idle" });
  }

  get connected(): boolean {
    return this.authed;
  }

  /** Called by the host whenever tabs change: delegate new tabs, revoke closed ones, mirror pause state. */
  syncTabs(): void {
    if (!this.authed) return;
    const tabs = this.opts.host.tabs();
    const live = new Set(tabs.map((tab) => tab.tabId));
    for (const tabId of [...this.sent.keys()]) {
      if (live.has(tabId)) continue;
      this.sent.delete(tabId);
      this.send({ type: "revoke_tab", tabId, reason: "Tab closed in Helm Desktop" });
    }
    for (const tabId of [...this.revoked]) if (!live.has(tabId)) this.revoked.delete(tabId);
    for (const tab of tabs) {
      if (this.revoked.has(tab.tabId)) continue;
      const previous = this.sent.get(tab.tabId);
      const snapshot = { url: tab.url, title: tab.title, active: tab.active, paused: tab.paused };
      if (!previous || previous.url !== tab.url || previous.title !== tab.title || previous.active !== tab.active) {
        this.send({ type: "delegate_tab", tab: tabInfo(tab) });
      }
      if (previous ? previous.paused !== tab.paused : tab.paused) {
        this.send({
          type: "human_takeover", tabId: tab.tabId, initiatedBy: "human", active: tab.paused,
          reason: tab.paused ? "Owner took over in Helm Desktop" : "Owner resumed the agent in Helm Desktop",
        });
      }
      this.sent.set(tab.tabId, snapshot);
    }
  }

  /** The owner resumed a tab helmd had revoked: hand it back. */
  restore(tabId: number): void {
    if (!this.revoked.delete(tabId)) return;
    this.sent.delete(tabId);
    this.syncTabs();
  }

  /** Handle one frame from helmd. Public for tests. */
  async handle(raw: string): Promise<void> {
    let msg: ChromeExtMessage;
    try {
      msg = ChromeExtMessage.parse(JSON.parse(raw));
    } catch {
      return;
    }
    switch (msg.type) {
      case "auth_ok":
        this.authed = true;
        this.attempt = 0;
        this.setStatus({ state: "connected", origin: this.target?.origin });
        this.sent.clear();
        this.syncTabs();
        break;
      case "auth_failed":
        this.authed = false;
        this.stopped = true;
        this.clearRetry();
        this.setStatus({ state: "auth_failed", origin: this.target?.origin, error: msg.reason });
        break;
      case "ping":
        this.send({ type: "pong", nonce: msg.nonce });
        break;
      case "list_tabs":
        this.send({
          type: "tabs", requestId: msg.requestId,
          tabs: this.opts.host.tabs().map((tab) => tabInfo(tab, !this.revoked.has(tab.tabId))),
        });
        break;
      case "action":
        await this.action(msg.request);
        break;
      case "open_tab":
        await this.openTab(msg);
        break;
      case "close_tab":
        await this.closeTab(msg);
        break;
      case "human_takeover": {
        // Record first so the host's change notification does not echo it back as a human takeover.
        const sent = this.sent.get(msg.tabId);
        if (sent) sent.paused = msg.active;
        this.opts.host.setPaused(msg.tabId, msg.active);
        break;
      }
      case "revoke_tab":
        this.revoked.add(msg.tabId);
        this.sent.delete(msg.tabId);
        break;
      case "stop_all":
        for (const tab of this.opts.host.tabs()) this.revoked.add(tab.tabId);
        this.sent.clear();
        this.opts.host.stopAll(msg.reason);
        break;
      default:
        break;
    }
  }

  private async action(request: BrowserActionRequest): Promise<void> {
    const tab = this.opts.host.tabs().find((item) => item.tabId === request.tabId);
    const fail = (error: string): BrowserActionResult => ({ requestId: request.id, ok: false, error });
    let result: BrowserActionResult;
    if (!tab || this.revoked.has(request.tabId)) result = fail(`tab ${request.tabId} is not delegated to Helm`);
    else if (tab.paused) result = fail("Human takeover is active on this tab");
    else {
      try {
        result = await this.opts.host.runAction(request);
      } catch (error) {
        result = fail(error instanceof Error ? error.message : String(error));
      }
    }
    this.send({ type: "action_result", result });
  }

  private async openTab(msg: Extract<ChromeExtMessage, { type: "open_tab" }>): Promise<void> {
    const { requestId } = msg;
    const fail = (error: string) => this.send({ type: "open_tab_result", requestId, ok: false, error });
    if (!this.opts.host.openTab) return fail("This Helm Desktop cannot open tabs for agents");
    let tab: PodBrowserTab;
    try {
      tab = await this.opts.host.openTab({
        ...(msg.url && { url: msg.url }), ...(msg.appId && { appId: msg.appId }), ...(msg.newTab && { newTab: true }),
        activate: msg.activate === true,
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    // An existing tab the owner withdrew (stop_all / revoke) stays withdrawn.
    if (this.revoked.has(tab.tabId)) return fail(`tab ${tab.tabId} is not delegated to Helm`);
    // Delegate it now (not on the next coalesced sync) so the agent can act on it right away.
    this.syncTabs();
    this.send({ type: "open_tab_result", requestId, ok: true, tab: tabInfo(tab) });
  }

  private async closeTab(msg: Extract<ChromeExtMessage, { type: "close_tab" }>): Promise<void> {
    const { requestId } = msg;
    const fail = (error: string) => this.send({ type: "close_tab_result", requestId, ok: false, error });
    if (!this.opts.host.closeTab) return fail("This Helm Desktop cannot close tabs for agents");
    try {
      await this.opts.host.closeTab(msg.tabId);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    this.syncTabs();
    this.send({ type: "close_tab_result", requestId, ok: true });
  }

  private open(): void {
    const target = this.target;
    if (!target || this.stopped) return;
    this.setStatus({ state: "connecting", origin: target.origin });
    let socket: BridgeSocket;
    try {
      socket = this.opts.createSocket(bridgeUrl(target.origin));
    } catch (error) {
      this.scheduleRetry(error instanceof Error ? error.message : String(error));
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.sendRaw(socket, {
        type: "hello", protocolVersion: CHROME_EXT_PROTOCOL_VERSION, extensionVersion: this.opts.version,
        browser: BRIDGE_BROWSER, profileLabel: BRIDGE_PROFILE_LABEL, token: target.token,
      });
    };
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      const data = typeof event.data === "string" ? event.data : String(event.data);
      void this.handle(data);
    };
    socket.onerror = () => { /* onclose follows */ };
    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.authed = false;
      this.sent.clear();
      if (this.stopped) return;
      this.scheduleRetry(event.reason || (event.code ? `closed (${event.code})` : "connection closed"));
    };
  }

  private scheduleRetry(error: string): void {
    if (this.stopped) return;
    this.attempt += 1;
    this.setStatus({ state: "disconnected", origin: this.target?.origin, error });
    const delay = (this.opts.backoff ?? defaultBackoff)(this.attempt);
    const set = this.opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    this.timer = set(() => { this.timer = undefined; this.open(); }, delay);
  }

  private clearRetry(): void {
    if (this.timer === undefined) return;
    (this.opts.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = undefined;
  }

  private send(message: ChromeExtMessage): void {
    if (this.socket) this.sendRaw(this.socket, message);
  }

  private sendRaw(socket: BridgeSocket, message: ChromeExtMessage): void {
    if (socket.readyState !== OPEN) return;
    try {
      socket.send(JSON.stringify(ChromeExtMessage.parse(message)));
    } catch {
      // closing socket: onclose schedules the reconnect
    }
  }

  private setStatus(status: BridgeStatus): void {
    this.status = status;
    this.opts.onStatus?.(status);
  }
}

/** Parse an incoming action request defensively (fills schema defaults such as `timeoutMs`). */
export const parseActionRequest = (raw: unknown) => BrowserActionRequest.parse(raw);
