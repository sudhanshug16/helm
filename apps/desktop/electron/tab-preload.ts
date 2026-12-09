/**
 * Sandboxed preload attached to embedded Chromium tabs (`WebContentsView`).
 * Captures `window.Notification` and `ServiceWorkerRegistration.prototype.showNotification`
 * in the page's main world so Helm can parse and resurface notifications (e.g. Slack)
 * with click-to-focus & deep-link support, without duplicating raw Chromium popups.
 */
import { ipcRenderer, webFrame } from "electron";
import { EVENTS, IPC } from "./channels";

const NONCE = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
const CLICK_EVENT = `helm-notif-click-${NONCE}`;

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

  // Discover the app's advertised high-resolution app icons (Web App Manifest icons + apple-touch-icon)
  // and live favicons, forwarding ordered absolute URLs to Helm's DockManager.
  var lastIconSig = "";
  var iconTimer = null;
  function parseIconSize(sizes) {
    if (!sizes) return 0;
    var best = 0;
    var parts = String(sizes).toLowerCase().split(/\\s+/);
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === "any") return 512;
      var m = parts[i].match(/^(\\d+)x(\\d+)$/);
      if (m) best = Math.max(best, Number(m[1]) || 0, Number(m[2]) || 0);
    }
    return best;
  }
  function absUrl(href, base) {
    try { return new URL(href, base || window.location.href).href; } catch (e) { return null; }
  }
  function collectAppIcons() {
    var touch = [];
    var favs = [];
    var manifestHref = null;
    var links = document.querySelectorAll ? document.querySelectorAll("link[rel]") : [];
    for (var i = 0; i < links.length; i++) {
      var el = links[i];
      var rel = String(el.getAttribute("rel") || "").toLowerCase();
      var href = el.getAttribute("href");
      if (!href) continue;
      var resolved = absUrl(href, window.location.href);
      if (!resolved) continue;
      if (rel.indexOf("manifest") !== -1 && !manifestHref) {
        manifestHref = resolved;
      } else if (rel.indexOf("apple-touch-icon") !== -1) {
        touch.push({ url: resolved, size: parseIconSize(el.getAttribute("sizes")) || 180 });
      } else if (rel.indexOf("icon") !== -1) {
        favs.push({ url: resolved, size: parseIconSize(el.getAttribute("sizes")) });
      }
    }
    touch.sort(function(a, b) { return b.size - a.size; });
    favs.sort(function(a, b) { return b.size - a.size; });

    function publish(manifestIcons) {
      var appIcons = [];
      var seen = {};
      function pushUnique(list, url) {
        if (!url || seen[url]) return;
        seen[url] = true;
        list.push(url);
      }
      for (var j = 0; j < manifestIcons.length; j++) pushUnique(appIcons, manifestIcons[j]);
      for (var k = 0; k < touch.length; k++) pushUnique(appIcons, touch[k].url);
      var favUrls = [];
      var seenFav = {};
      for (var m = 0; m < favs.length; m++) {
        if (!seenFav[favs[m].url]) { seenFav[favs[m].url] = true; favUrls.push(favs[m].url); }
      }
      var sig = JSON.stringify({ appIcons: appIcons, favicons: favUrls });
      if (sig === lastIconSig) return;
      lastIconSig = sig;
      window.postMessage({ __helmIcon: NONCE, payload: { appIcons: appIcons, favicons: favUrls } }, "*");
    }

    if (manifestHref && typeof fetch === "function") {
      fetch(manifestHref, { credentials: "include" })
        .then(function(r) { return r.ok ? r.json() : null; })
        .then(function(manifest) {
          var icons = [];
          if (manifest && Array.isArray(manifest.icons)) {
            var ranked = manifest.icons
              .filter(function(item) { return item && typeof item.src === "string" && String(item.purpose || "").indexOf("monochrome") === -1; })
              .map(function(item) {
                var s = parseIconSize(item.sizes);
                var isPng = /\\.png(\\?|$)/i.test(item.src) || String(item.type || "").indexOf("png") !== -1;
                return { url: absUrl(item.src, manifestHref), score: s + (isPng ? 50 : 0) };
              })
              .filter(function(item) { return !!item.url; });
            ranked.sort(function(a, b) { return b.score - a.score; });
            for (var n = 0; n < ranked.length; n++) icons.push(ranked[n].url);
          }
          publish(icons);
        })
        .catch(function() { publish([]); });
    } else {
      publish([]);
    }
  }
  function scheduleIcons() {
    if (iconTimer) clearTimeout(iconTimer);
    iconTimer = setTimeout(collectAppIcons, 250);
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scheduleIcons, { once: true });
  } else {
    scheduleIcons();
  }
  window.addEventListener("load", scheduleIcons, { once: true });
  if (typeof MutationObserver !== "undefined") {
    var startObs = function() {
      if (!document.head) return;
      try {
        new MutationObserver(scheduleIcons).observe(document.head, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["href", "rel", "sizes"],
        });
      } catch (e) {}
    };
    if (document.head) startObs();
    else document.addEventListener("DOMContentLoaded", startObs, { once: true });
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
  const msg = event.data as { __helmNotif?: string; __helmBadge?: string; __helmIcon?: string; payload?: unknown } | null;
  if (!msg || !msg.payload) return;
  if (msg.__helmNotif === NONCE) {
    ipcRenderer.send(IPC.tabNotification, msg.payload);
  } else if (msg.__helmBadge === NONCE) {
    ipcRenderer.send(IPC.tabBadge, msg.payload);
  } else if (msg.__helmIcon === NONCE) {
    ipcRenderer.send(IPC.tabIcon, msg.payload);
  }
});

ipcRenderer.on(EVENTS.tabNotificationClick, (_event, id: unknown) => {
  if (typeof id !== "string" || !id) return;
  void webFrame.executeJavaScript(
    `window.dispatchEvent(new CustomEvent(${JSON.stringify(CLICK_EVENT)}, { detail: { id: ${JSON.stringify(id)} } }))`,
  ).catch(() => {});
});

// Inject before page scripts run so apps like Slack immediately see Notification.permission === "granted".
void webFrame.executeJavaScript(PAGE_BRIDGE_SCRIPT).catch(() => {});
