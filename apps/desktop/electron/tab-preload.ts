/**
 * Sandboxed preload attached to embedded Chromium tabs (`WebContentsView`).
 * Captures `window.Notification` and `ServiceWorkerRegistration.prototype.showNotification`
 * in the page's main world so Helm can parse and resurface notifications (e.g. Slack)
 * with click-to-focus & deep-link support, without duplicating raw Chromium popups.
 * Also keeps the page's focus state (`document.hasFocus()`, `window` focus/blur) in line with
 * Helm's (see tab-focus-state.ts), so Slack & co. notify while Helm is in the background.
 */
import { ipcRenderer, webFrame } from "electron";
import { EVENTS, IPC } from "./channels";
import { deepActiveElement, isEditableElement, navHistoryKey, navMouseButton } from "../src/lib/nav-history";
import { tabFocusBridgeScript, tabFocusEventNames } from "./tab-focus-state";

const NONCE = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
const CLICK_EVENT = `helm-notif-click-${NONCE}`;
const FOCUS_EVENT_BASE = `helm-focus-${NONCE}`;
const FOCUS_EVENTS = tabFocusEventNames(FOCUS_EVENT_BASE);

const PAGE_BRIDGE_SCRIPT = `(function() {
  if (window.__helmNotificationBridge) return;
  window.__helmNotificationBridge = true;
  var NONCE = ${JSON.stringify(NONCE)};
  var CLICK_EVENT = ${JSON.stringify(CLICK_EVENT)};
  var NativeNotification = window.Notification;
  var instances = new Map();
  var seq = 0;

  function safeClone(val) {
    if (val === undefined || val === null) return undefined;
    try { return JSON.parse(JSON.stringify(val)); } catch (e) { return undefined; }
  }

  function emit(title, options, instance) {
    var id = "n_" + (++seq) + "_" + Date.now().toString(36);
    if (instance) {
      instances.set(id, instance);
      if (instances.size > 100) {
        var oldest = instances.keys().next().value;
        if (oldest) instances.delete(oldest);
      }
    }
    var opts = options && typeof options === "object" ? options : {};
    window.postMessage({
      __helmNotif: NONCE,
      payload: {
        id: id,
        title: String(title || ""),
        body: opts.body !== undefined ? String(opts.body) : "",
        tag: opts.tag !== undefined ? String(opts.tag) : undefined,
        icon: opts.icon !== undefined ? String(opts.icon) : undefined,
        silent: !!opts.silent,
        data: safeClone(opts.data),
        pageUrl: String(window.location.href || ""),
      },
    }, "*");
    return id;
  }

  function HelmNotification(title, options) {
    var opts = options && typeof options === "object" ? options : {};
    var target = new EventTarget();
    var self = this;
    self.title = String(title || "");
    self.body = opts.body !== undefined ? String(opts.body) : "";
    self.tag = opts.tag !== undefined ? String(opts.tag) : "";
    self.icon = opts.icon !== undefined ? String(opts.icon) : "";
    self.data = opts.data;
    self.silent = !!opts.silent;
    self.onclick = null;
    self.onclose = null;
    self.onerror = null;
    self.onshow = null;
    self.addEventListener = target.addEventListener.bind(target);
    self.removeEventListener = target.removeEventListener.bind(target);
    self.dispatchEvent = target.dispatchEvent.bind(target);
    self._id = emit(title, opts, self);
    self.close = function() {
      instances.delete(self._id);
      if (typeof self.onclose === "function") {
        try { self.onclose(new Event("close")); } catch (e) {}
      }
      self.dispatchEvent(new Event("close"));
    };
    setTimeout(function() {
      if (typeof self.onshow === "function") {
        try { self.onshow(new Event("show")); } catch (e) {}
      }
      self.dispatchEvent(new Event("show"));
    }, 0);
  }

  Object.defineProperty(HelmNotification, "permission", {
    get: function() { return "granted"; },
    configurable: true,
  });
  HelmNotification.requestPermission = function(cb) {
    if (typeof cb === "function") { try { cb("granted"); } catch (e) {} }
    return Promise.resolve("granted");
  };
  if (NativeNotification && NativeNotification.maxActions !== undefined) {
    HelmNotification.maxActions = NativeNotification.maxActions;
  }

  try {
    Object.defineProperty(window, "Notification", {
      value: HelmNotification,
      writable: true,
      configurable: true,
    });
  } catch (e) {
    window.Notification = HelmNotification;
  }

  if (typeof ServiceWorkerRegistration !== "undefined" && ServiceWorkerRegistration.prototype) {
    var origShow = ServiceWorkerRegistration.prototype.showNotification;
    ServiceWorkerRegistration.prototype.showNotification = function(title, options) {
      emit(title, options, null);
      return Promise.resolve();
    };
    ServiceWorkerRegistration.prototype.__helmOrigShowNotification = origShow;
  }

  // Hook Badging API (used by Slack Web, Gmail, Linear, and modern PWAs for live unread counts).
  if (typeof navigator !== "undefined") {
    var emitBadge = function(count, hasDot) {
      window.postMessage({
        __helmBadge: NONCE,
        payload: { count: count, hasDot: !!hasDot },
      }, "*");
    };
    try {
      var origSetBadge = typeof navigator.setAppBadge === "function" ? navigator.setAppBadge.bind(navigator) : null;
      var origClearBadge = typeof navigator.clearAppBadge === "function" ? navigator.clearAppBadge.bind(navigator) : null;
      Object.defineProperty(navigator, "setAppBadge", {
        value: function(contents) {
          if (contents === undefined || contents === null) {
            emitBadge(0, true);
          } else {
            var num = Math.max(0, Math.floor(Number(contents) || 0));
            emitBadge(num, false);
          }
          return origSetBadge ? origSetBadge(contents).catch(function() {}) : Promise.resolve();
        },
        writable: true,
        configurable: true,
      });
      Object.defineProperty(navigator, "clearAppBadge", {
        value: function() {
          emitBadge(0, false);
          return origClearBadge ? origClearBadge().catch(function() {}) : Promise.resolve();
        },
        writable: true,
        configurable: true,
      });
    } catch (e) {}
  }

  window.addEventListener(CLICK_EVENT, function(ev) {
    var id = ev && ev.detail && ev.detail.id;
    var inst = id ? instances.get(id) : undefined;
    if (!inst) return;
    instances.delete(id);
    var clickEv = new Event("click");
    if (typeof inst.onclick === "function") {
      try { inst.onclick(clickEv); } catch (e) {}
    }
    inst.dispatchEvent(clickEv);
  });
})();`;

window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  const msg = event.data as { __helmNotif?: string; __helmBadge?: string; payload?: unknown } | null;
  if (!msg || !msg.payload) return;
  if (msg.__helmNotif === NONCE) {
    ipcRenderer.send(IPC.tabNotification, msg.payload);
  } else if (msg.__helmBadge === NONCE) {
    ipcRenderer.send(IPC.tabBadge, msg.payload);
  }
});

ipcRenderer.on(EVENTS.tabNotificationClick, (_event, id: unknown) => {
  if (typeof id !== "string" || !id) return;
  void webFrame.executeJavaScript(
    `window.dispatchEvent(new CustomEvent(${JSON.stringify(CLICK_EVENT)}, { detail: { id: ${JSON.stringify(id)} } }))`,
  ).catch(() => {});
});

// ---------------------------------------------------------------------------
// Zero-layout-shift floating overlays (bottom-left link preview & frameless
// top loading bar) rendered inside a closed Shadow DOM in the isolated preload
// world. Uses CSSOM property setters + Web Animations API so strict page CSP
// (`style-src 'none'`) never logs a violation and page layout never shifts.
// ---------------------------------------------------------------------------
interface TabOverlayElements {
  host: HTMLDivElement;
  pill: HTMLDivElement;
  loaderTrack: HTMLDivElement;
  loaderBar: HTMLDivElement;
  loaderAnim?: Animation;
}

let overlayEls: TabOverlayElements | null = null;
let pendingTargetUrl = "";
let pendingLoading = false;
let mountScheduled = false;

function ensureTabOverlay(): TabOverlayElements | null {
  const root = document.documentElement;
  if (!root) {
    if (!mountScheduled) {
      mountScheduled = true;
      window.addEventListener("DOMContentLoaded", () => {
        mountScheduled = false;
        syncTabOverlay();
      }, { once: true });
    }
    return null;
  }

  if (overlayEls) {
    if (!overlayEls.host.isConnected) root.appendChild(overlayEls.host);
    return overlayEls;
  }

  const host = document.createElement("div");
  host.setAttribute("data-helm-tab-overlay", "");
  Object.assign(host.style, {
    all: "initial",
    position: "fixed",
    inset: "0",
    pointerEvents: "none",
    zIndex: "2147483647",
    contain: "layout style",
  });

  const shadow = host.attachShadow({ mode: "closed" });

  const loaderTrack = document.createElement("div");
  Object.assign(loaderTrack.style, {
    position: "fixed",
    top: "0",
    left: "0",
    right: "0",
    height: "2px",
    overflow: "hidden",
    pointerEvents: "none",
    backgroundColor: "rgba(56, 189, 248, 0.16)",
    opacity: "0",
    visibility: "hidden",
    transition: "opacity 120ms ease",
  });

  const loaderBar = document.createElement("div");
  Object.assign(loaderBar.style, {
    position: "absolute",
    top: "0",
    bottom: "0",
    left: "0",
    width: "35%",
    borderRadius: "9999px",
    backgroundColor: "#38bdf8",
    willChange: "transform",
  });
  loaderTrack.appendChild(loaderBar);

  let loaderAnim: Animation | undefined;
  if (typeof loaderBar.animate === "function") {
    loaderAnim = loaderBar.animate(
      [{ transform: "translateX(-100%)" }, { transform: "translateX(380%)" }],
      { duration: 1200, iterations: Infinity, easing: "ease-in-out" },
    );
    loaderAnim.pause();
  }

  const pill = document.createElement("div");
  Object.assign(pill.style, {
    position: "fixed",
    left: "0",
    bottom: "0",
    maxWidth: "min(65vw, 560px)",
    padding: "3px 10px 3px 8px",
    borderTopRightRadius: "6px",
    borderTop: "1px solid rgba(255, 255, 255, 0.1)",
    borderRight: "1px solid rgba(255, 255, 255, 0.1)",
    backgroundColor: "rgba(19, 22, 29, 0.94)",
    color: "#e5e7eb",
    boxShadow: "0 2px 10px rgba(0, 0, 0, 0.35)",
    fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace',
    fontSize: "11px",
    lineHeight: "1.35",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    pointerEvents: "none",
    userSelect: "none",
    opacity: "0",
    visibility: "hidden",
    transition: "opacity 100ms ease",
  });

  shadow.appendChild(loaderTrack);
  shadow.appendChild(pill);
  root.appendChild(host);

  overlayEls = { host, pill, loaderTrack, loaderBar, loaderAnim };
  return overlayEls;
}

function syncTabOverlay(): void {
  if (!pendingTargetUrl && !pendingLoading && !overlayEls) return;
  const els = ensureTabOverlay();
  if (!els) return;

  if (pendingTargetUrl) {
    els.pill.textContent = pendingTargetUrl;
    els.pill.style.visibility = "visible";
    els.pill.style.opacity = "1";
  } else {
    els.pill.style.opacity = "0";
    els.pill.style.visibility = "hidden";
  }

  if (pendingLoading) {
    els.loaderTrack.style.visibility = "visible";
    els.loaderTrack.style.opacity = "1";
    els.loaderAnim?.play();
  } else {
    els.loaderTrack.style.opacity = "0";
    els.loaderTrack.style.visibility = "hidden";
    els.loaderAnim?.pause();
  }
}

ipcRenderer.on(EVENTS.tabTargetUrl, (_event, url: unknown) => {
  pendingTargetUrl = typeof url === "string" ? url : "";
  syncTabOverlay();
});

ipcRenderer.on(EVENTS.tabLoading, (_event, loading: unknown) => {
  pendingLoading = Boolean(loading);
  syncTabOverlay();
});

// ---------------------------------------------------------------------------
// Back / Forward from the page (see `src/lib/nav-history.ts`). Everything reported here is tab-scoped: it moves only
// this page's own history, a no-op at its end — never the app stack.
// ⌘[ / ⌘] (always the app stack) and BrowserBack / BrowserForward are intercepted in the main process
// (`before-input-event`), which sees them before this page does.
// The arrow shortcuts are taken here because only the page knows whether a text field has focus:
// ⌘← / ⌘→ (macOS) and Alt+← / Alt+→ (Linux, Windows) move the caret in Slack's composer, inputs and editors, so
// they go Back / Forward only when no editable element (through open shadow roots) has focus and the page did not
// handle the key itself. Focus inside an iframe never reaches this document, so embedded editors are never touched.
// Mouse thumb buttons (button 3 = Back, 4 = Forward) are reported on `mouseup`; on Windows / Linux the window's
// `app-command` twin of the same press is dropped in the main process.
// Listeners are registered before any page script and in the bubble phase, so `defaultPrevented` reflects the page.
// ---------------------------------------------------------------------------
const MAC = process.platform === "darwin";

window.addEventListener("keydown", (event) => {
  const nav = navHistoryKey(event, MAC);
  if (!nav || nav.kind !== "arrow" || event.defaultPrevented || event.isComposing) return;
  const target = event.composedPath()[0] ?? event.target;
  if (document.designMode === "on" || isEditableElement(target) || isEditableElement(deepActiveElement(document))) return;
  event.preventDefault();
  ipcRenderer.send(IPC.tabNavHistory, { direction: nav.direction, source: "keyboard" });
});

window.addEventListener("mouseup", (event) => {
  const direction = navMouseButton(event.button);
  if (!direction || event.defaultPrevented) return;
  event.preventDefault();
  ipcRenderer.send(IPC.tabNavHistory, { direction, source: "mouse" });
});

const UNTOUCHED_AUTH_HOST = /(?:^|\.)(?:accounts\.google\.com|login\.microsoftonline\.com|appleid\.apple\.com|idmsa\.apple\.com)$/i;

/** Helm's focus state for this page as it starts (a background-preloaded Web App starts unfocused). */
function initialTabFocus(): boolean {
  try {
    const focused: unknown = ipcRenderer.sendSync(IPC.tabFocusQuery);
    return typeof focused === "boolean" ? focused : true;
  } catch {
    return true; // Unknown: the bridge then follows Chromium's own focus state.
  }
}

// Main → page focus updates. Events dispatched here (isolated world) reach the main-world bridge's listeners.
ipcRenderer.on(EVENTS.tabFocusState, (_event, focused: unknown) => {
  if (typeof focused !== "boolean") return;
  window.dispatchEvent(new Event(focused ? FOCUS_EVENTS.focused : FOCUS_EVENTS.unfocused));
});

// Inject before page scripts run so apps like Slack immediately see Notification.permission === "granted".
// Skip identity-provider sign-in pages so Google/Microsoft/Apple auth see untouched native browser APIs.
if (!UNTOUCHED_AUTH_HOST.test(window.location.hostname || "")) {
  void webFrame.executeJavaScript(PAGE_BRIDGE_SCRIPT).catch(() => {});
  void webFrame.executeJavaScript(tabFocusBridgeScript(initialTabFocus(), FOCUS_EVENT_BASE)).catch(() => {});
}
