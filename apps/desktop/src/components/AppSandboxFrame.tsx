import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, Flag } from "lucide-react";
import {
  CHAT_UI_MAX_HEIGHT,
  CHAT_UI_MAX_PAYLOAD_BYTES,
  CHAT_UI_MIN_HEIGHT,
  safePublicWebUrl,
  SANDBOX_CONNECTION_ALLOWLIST,
  SANDBOX_SHELL_HEADERS,
  type AutomationUiRenderResult,
} from "@helm/protocol";
import type { HubAutomationsApi } from "../lib/helm-client";
import type { IssueDraft } from "../lib/automations";
import { errorText } from "../store/useHelmStore";
import { cx, openExternal } from "./ui";

/**
 * The one sandbox for all untrusted HTML in Helm (chat `helm_show` HTML, MCP Apps `ui://`,
 * and `uiMode: "sandbox"` automations).
 *
 * Security boundaries:
 * - `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" allow="… 'none'">`:
 *   opaque `null` origin (no cookies, localStorage, sessionStorage, indexedDB, Helm DOM,
 *   parent access, top navigation, popups, forms, modals, downloads, or device permissions).
 * - Strict CSP in both `app-sandbox.html` and the injected document:
 *   no network (`default-src 'none'; connect-src 'none'; img-src data: blob:; font-src data:;
 *   media-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none';
 *   manifest-src 'none'; form-action 'none'; base-uri 'none';`), plus `x-dns-prefetch-control: off`
 *   and static stripping of `<meta http-equiv="refresh">`, `<base>`, `<link rel="dns-prefetch|…">`,
 *   and `ping` attributes. Combined with Helm's parent `frame-src 'self'`, even self-navigation
 *   attempts cannot reach external hosts.
 * - Process isolation + hang watchdog: modern Chromium places opaque-origin sandboxed iframes in
 *   a separate renderer process (`IsolateSandboxedIframes`), so an endless loop inside the widget
 *   does not freeze Helm's UI; our ping watchdog detects unresponsive frames, unmounts them, and
 *   reports an error so `UiPart` falls back to the plain-text summary.
 * - Protocol: supports both `window.helmApp` (nonce-checked) and the MCP Apps JSON-RPC 2.0
 *   extension (`io.modelcontextprotocol/ui`: `ui/initialize`, `ui/notifications/initialized`,
 *   `ui/notifications/size-changed`, `ui/notifications/host-context-changed`,
 *   `ui/notifications/tool-input`, `ui/notifications/tool-result`, `tools/call`, `ui/open-link`,
 *   `ui/message`, `ui/request-display-mode`, `ui/update-model-context`, `ui/resource-teardown`,
 *   `notifications/message`, `ping`).
 */

export { SANDBOX_CONNECTION_ALLOWLIST, SANDBOX_SHELL_HEADERS };
export const SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'none'; form-action 'none'; base-uri 'none';";
/** Only scripts may run: no same-origin, top navigation, popups, forms, or modals. */
export const SANDBOX_FLAGS = "allow-scripts";
/** Deny all powerful browser features explicitly. */
export const SANDBOX_ALLOW =
  "accelerometer 'none'; camera 'none'; geolocation 'none'; gyroscope 'none'; magnetometer 'none'; microphone 'none'; payment 'none'; usb 'none'; clipboard-read 'none'; clipboard-write 'none'; display-capture 'none'";
export const SANDBOX_SHELL_URL = "./app-sandbox.html";
export const MAX_SANDBOX_DOC_BYTES = CHAT_UI_MAX_PAYLOAD_BYTES;
export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26";
const MAX_MESSAGE_BYTES = 512 * 1024;
const MAX_UI_MESSAGE_CHARS = 8_000;
export const MAX_VIEW_ISSUE_CHARS = 500;

export type SandboxThemeMode = "dark" | "light";
export type SandboxDisplayMode = "inline" | "fullscreen";

export interface SandboxThemeSnapshot {
  theme: SandboxThemeMode;
  helmVars: Record<string, string>;
  mcpVars: Record<string, string>;
}

const HELM_DARK_VARS: Record<string, string> = {
  "--c-canvas": "#090a0d",
  "--c-rail": "#0e1015",
  "--c-surface": "#13161d",
  "--c-raised": "#171a22",
  "--c-hover": "#1a1e27",
  "--c-active": "#20242e",
  "--c-line": "rgb(255 255 255 / 0.09)",
  "--c-line-2": "rgb(255 255 255 / 0.16)",
  "--c-fg": "#f3f4f6",
  "--c-fg-2": "#9ba1ae",
  "--c-fg-3": "#6c7383",
  "--c-primary": "#e5e7eb",
  "--c-primary-hover": "#ffffff",
  "--c-primary-ink": "#0b0c10",
  "--c-field": "rgb(255 255 255 / 0.04)",
  "--c-ok": "#34d399",
  "--c-warn": "#fbbf24",
  "--c-bad": "#fb7185",
  "--c-info": "#38bdf8",
  "--c-ok-soft": "rgb(52 211 153 / 0.12)",
  "--c-warn-soft": "rgb(251 191 36 / 0.12)",
  "--c-bad-soft": "rgb(251 113 133 / 0.12)",
  "--c-info-soft": "rgb(56 189 248 / 0.12)",
  "--c-code": "#0c0e12",
  "--font-sans": '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", system-ui, sans-serif',
  "--font-mono": '"JetBrains Mono", "SF Mono", ui-monospace, "Cascadia Code", Menlo, monospace',
};

const HELM_LIGHT_VARS: Record<string, string> = {
  "--c-canvas": "#fafafb",
  "--c-rail": "#f3f4f6",
  "--c-surface": "#ffffff",
  "--c-raised": "#ffffff",
  "--c-hover": "#eef0f3",
  "--c-active": "#e6e8ec",
  "--c-line": "rgb(15 17 22 / 0.09)",
  "--c-line-2": "rgb(15 17 22 / 0.16)",
  "--c-fg": "#0e1015",
  "--c-fg-2": "#4b5160",
  "--c-fg-3": "#737986",
  "--c-primary": "#15171d",
  "--c-primary-hover": "#000000",
  "--c-primary-ink": "#f5f6f8",
  "--c-field": "rgb(15 17 22 / 0.03)",
  "--c-ok": "#059669",
  "--c-warn": "#b45309",
  "--c-bad": "#e11d48",
  "--c-info": "#0284c7",
  "--c-ok-soft": "rgb(5 150 105 / 0.1)",
  "--c-warn-soft": "rgb(180 83 9 / 0.1)",
  "--c-bad-soft": "rgb(225 29 72 / 0.09)",
  "--c-info-soft": "rgb(2 132 199 / 0.09)",
  "--c-code": "#f6f7f9",
  "--font-sans": '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", system-ui, sans-serif',
  "--font-mono": '"JetBrains Mono", "SF Mono", ui-monospace, "Cascadia Code", Menlo, monospace',
};

function mcpStyleVars(v: Record<string, string>): Record<string, string> {
  return {
    "--color-background-primary": v["--c-surface"]!,
    "--color-background-secondary": v["--c-canvas"]!,
    "--color-background-tertiary": v["--c-hover"]!,
    "--color-background-inverse": v["--c-primary"]!,
    "--color-background-ghost": v["--c-field"]!,
    "--color-background-info": v["--c-info-soft"]!,
    "--color-background-danger": v["--c-bad-soft"]!,
    "--color-background-success": v["--c-ok-soft"]!,
    "--color-background-warning": v["--c-warn-soft"]!,
    "--color-text-primary": v["--c-fg"]!,
    "--color-text-secondary": v["--c-fg-2"]!,
    "--color-text-tertiary": v["--c-fg-3"]!,
    "--color-text-inverse": v["--c-primary-ink"]!,
    "--color-text-info": v["--c-info"]!,
    "--color-text-danger": v["--c-bad"]!,
    "--color-text-success": v["--c-ok"]!,
    "--color-text-warning": v["--c-warn"]!,
    "--color-border-primary": v["--c-line"]!,
    "--color-border-secondary": v["--c-line-2"]!,
    "--color-border-info": v["--c-info"]!,
    "--color-border-danger": v["--c-bad"]!,
    "--color-border-success": v["--c-ok"]!,
    "--color-border-warning": v["--c-warn"]!,
    "--font-sans": v["--font-sans"]!,
    "--font-mono": v["--font-mono"]!,
    "--border-radius-xs": "4px",
    "--border-radius-sm": "6px",
    "--border-radius-md": "8px",
    "--border-radius-lg": "12px",
    "--border-radius-xl": "16px",
    "--border-radius-full": "9999px",
    "--border-width-regular": "1px",
  };
}

/** Read Helm's active dark/light tokens (live computed CSS vars in browser, static defaults in SSR). */
export function readHelmSandboxTheme(forced?: SandboxThemeMode): SandboxThemeSnapshot {
  const hasDom = typeof document !== "undefined" && !!document.documentElement;
  const detected: SandboxThemeMode = forced
    ?? (hasDom && document.documentElement.dataset.theme === "light" ? "light" : "dark");
  const base = detected === "light" ? HELM_LIGHT_VARS : HELM_DARK_VARS;
  const helmVars: Record<string, string> = { ...base };
  if (hasDom && !forced && typeof getComputedStyle === "function") {
    try {
      const style = getComputedStyle(document.documentElement);
      for (const key of Object.keys(base)) {
        const val = style.getPropertyValue(key).trim();
        if (val) helmVars[key] = val;
      }
    } catch {
      // keep static fallback tokens
    }
  }
  return { theme: detected, helmVars, mcpVars: mcpStyleVars(helmVars) };
}

/** Build the `<style>` text injected into the sandbox and updated live on dark/light switch. */
export function sandboxThemeCss(snapshot: SandboxThemeSnapshot): string {
  const decls = [...Object.entries(snapshot.helmVars), ...Object.entries(snapshot.mcpVars)]
    .map(([k, v]) => `${k}:${v};`)
    .join("");
  return `:root{color-scheme:${snapshot.theme};${decls}}*,*::before,*::after{box-sizing:border-box}html{margin:0;padding:0;height:auto;background:transparent}body{margin:0;padding:0;height:auto;min-height:0;display:flow-root;background:transparent;color:var(--c-fg);font-family:var(--font-sans);font-size:13.5px;line-height:1.5;-webkit-font-smoothing:antialiased}a{color:var(--c-info)}`;
}

export function newSandboxNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** JSON that is safe inside an inline `<script>` (no `</script>`, `<!--`, or line separators). */
export function scriptJson(value: unknown): string {
  return (JSON.stringify(value ?? null) ?? "null")
    .replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

const STRIP_META_REFRESH_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:"refresh"|'refresh'|refresh\b)[^>]*>/gi;
const STRIP_BASE_RE = /<base\b[^>]*>/gi;
const STRIP_LINK_RE = /<link\b[^>]*rel\s*=\s*(?:"[^"]*(?:dns-prefetch|preconnect|prefetch|preload|prerender|stylesheet|modulepreload|manifest|icon)[^"]*"|'[^']*(?:dns-prefetch|preconnect|prefetch|preload|prerender|stylesheet|modulepreload|manifest|icon)[^']*'|(?:dns-prefetch|preconnect|prefetch|preload|prerender|stylesheet|modulepreload|manifest|icon)\b)[^>]*>/gi;
const STRIP_PING_ATTR_RE = /\s+ping\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

/**
 * Remove navigation/network hint tags (`<meta http-equiv="refresh">`, `<base>`,
 * `<link rel="dns-prefetch|preconnect|prefetch|preload|stylesheet|…">`, `ping=`)
 * and unwrap full HTML5 documents so Helm's CSP, theme, and bridge always precede user markup.
 */
export function sanitizeSandboxHtml(rawHtml: string): { headHtml: string; bodyHtml: string } {
  let cleaned = rawHtml
    .replace(STRIP_META_REFRESH_RE, "")
    .replace(STRIP_BASE_RE, "")
    .replace(STRIP_LINK_RE, "")
    .replace(STRIP_PING_ATTR_RE, "");

  // If this is a full HTML5 document (standard for MCP Apps `ui://`), unwrap head & body cleanly.
  const hasDocWrapper = /<html\b|<body\b/i.test(cleaned);
  if (!hasDocWrapper) return { headHtml: "", bodyHtml: cleaned };

  cleaned = cleaned.replace(/<!doctype[^>]*>/gi, "");
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(cleaned);
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(cleaned);
  if (bodyMatch) {
    return {
      headHtml: headMatch?.[1] ?? "",
      bodyHtml: bodyMatch[1] ?? "",
    };
  }
  const stripped = cleaned
    .replace(/<\/?html\b[^>]*>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<\/?body\b[^>]*>/gi, "");
  return { headHtml: headMatch?.[1] ?? "", bodyHtml: stripped };
}

/**
 * The injected sandbox runtime:
 * - `window.helmApp` bridge (nonce-checked, frozen)
 * - Auto-height via `ResizeObserver` emitting `ui/notifications/size-changed`
 * - Live theme updates (updates `#helm-sandbox-theme` CSS + `data-theme` automatically)
 * - Host `ping` responder (so Helm detects hangs and unmounts frozen frames)
 * - Uncaught `error` / `unhandledrejection` reporting -> parent shows fallback
 * - Capture-phase `<a>` click interceptor -> routes valid web links to `ui/open-link` instead of navigating
 */
export function bridgeScript(nonce: string, initialData: unknown, initialTheme: SandboxThemeMode = "dark"): string {
  return `(function () {
  "use strict";
  var NONCE = ${scriptJson(nonce)};
  var pending = Object.create(null);
  var seq = 0;
  var currentTheme = ${scriptJson(initialTheme)};
  function post(message) {
    try { window.parent.postMessage(message, "*"); } catch (e) {}
  }
  function send(type, body) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      var message = { __helmApp: true, nonce: NONCE, id: id, type: type };
      for (var key in body) message[key] = body[key];
      post(message);
    });
  }
  function applyTheme(theme, css) {
    if (theme === "dark" || theme === "light") {
      currentTheme = theme;
      api.theme = theme;
      try { document.documentElement.dataset.theme = theme; } catch (e) {}
    }
    if (typeof css === "string") {
      var el = document.getElementById("helm-sandbox-theme");
      if (el) el.textContent = css;
    }
    try { window.dispatchEvent(new CustomEvent("helmapp:theme", { detail: { theme: currentTheme } })); } catch (e) {}
  }
  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.__helmAppTheme === true && data.nonce === NONCE) {
      applyTheme(data.theme, data.css);
      return;
    }
    if (data.__helmAppData === true && data.nonce === NONCE) {
      api.data = data.data;
      try { window.dispatchEvent(new CustomEvent("helmapp:data", { detail: api.data })); } catch (e) {}
      return;
    }
    if (data.jsonrpc === "2.0" && data.method === "ping" && data.id !== undefined) {
      post({ jsonrpc: "2.0", id: data.id, result: {} });
      return;
    }
    if (data.__helmAppReply !== true || data.nonce !== NONCE) return;
    var entry = pending[data.id];
    if (!entry) return;
    delete pending[data.id];
    if (data.ok) {
      if (data.result && typeof data.result === "object" && "data" in data.result) {
        api.data = data.result.data;
        try { window.dispatchEvent(new CustomEvent("helmapp:data", { detail: api.data })); } catch (e) {}
      }
      entry.resolve(data.result);
    } else {
      entry.reject(new Error(data.error || "Request failed"));
    }
  });
  var initial = ${scriptJson(initialData)};
  // Disable WebRTC / WebTransport constructors inside the sandbox before user markup runs (defense in depth alongside Connection-Allowlist: ()).
  try {
    ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection", "RTCDataChannel", "RTCSessionDescription", "RTCIceCandidate", "WebTransport"].forEach(function (name) {
      if (name in window) {
        Object.defineProperty(window, name, { value: undefined, writable: false, configurable: false });
      }
    });
  } catch (e) {}
  var api = {
    initialData: initial,
    data: initial,
    theme: currentTheme,
    callAction: function (action, payload) { return send("callAction", { action: String(action), payload: payload || {} }); },
    refresh: function (params) { return send("refresh", { params: params || {} }); },
    toast: function (message, tone) { return send("toast", { message: String(message), tone: tone || "neutral" }); },
    flagIssue: function (draft) { return send("flagIssue", { draft: draft || {} }); },
    openLink: function (url) { return send("openLink", { url: String(url) }); },
    sendMessage: function (text) { return send("sendMessage", { text: String(text) }); }
  };
  Object.defineProperty(window, "helmApp", { value: api, writable: false, configurable: false });

  // Report uncaught runtime errors so Helm shows the plain-text fallback instead of a broken box.
  var reportedErr = false;
  function reportError(msg) {
    if (reportedErr) return;
    reportedErr = true;
    post({ __helmApp: true, nonce: NONCE, id: 0, type: "runtimeError", message: String(msg || "Script error").slice(0, 500) });
  }
  window.addEventListener("error", function (ev) {
    reportError(ev && (ev.message || (ev.error && ev.error.message)) || "Script error");
  });
  window.addEventListener("unhandledrejection", function (ev) {
    var r = ev && ev.reason;
    reportError(r && r.message ? r.message : String(r || "Unhandled promise rejection"));
  });

  // Never let anchor clicks navigate the sandbox frame; route external http(s) links to host.
  document.addEventListener("click", function (ev) {
    var target = ev.target;
    while (target && target.nodeType === 1) {
      if (target.tagName === "A" && target.hasAttribute("href")) {
        var href = target.getAttribute("href") || "";
        if (!href.startsWith("#")) {
          ev.preventDefault();
          if (/^https?:\\/\\//i.test(href)) {
            post({ jsonrpc: "2.0", id: "link-" + (++seq), method: "ui/open-link", params: { url: href } });
          }
        }
        return;
      }
      target = target.parentElement;
    }
  }, true);

  // Measure content height with ResizeObserver (throttled) and emit MCP Apps size-changed.
  var lastH = 0;
  var lastW = 0;
  var measureTimer = 0;
  function measure() {
    measureTimer = 0;
    var root = document.documentElement;
    var body = document.body;
    if (!root || !body) return;
    // Measure body content height (not root.scrollHeight, which locks to the iframe viewport height and blocks shrinking).
    var rectH = body.getBoundingClientRect ? body.getBoundingClientRect().height : 0;
    var h = Math.ceil(Math.max(body.offsetHeight || 0, rectH || 0));
    var w = Math.ceil(Math.max(body.scrollWidth || 0, root.clientWidth || 0));
    if (h > 0 && (Math.abs(h - lastH) >= 2 || Math.abs(w - lastW) >= 4)) {
      lastH = h;
      lastW = w;
      post({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { width: w, height: h } });
    }
  }
  function scheduleMeasure() {
    if (measureTimer) return;
    measureTimer = setTimeout(measure, 40);
  }
  function boot() {
    post({ __helmApp: true, nonce: NONCE, id: 0, type: "booted" });
    measure();
    if (typeof ResizeObserver === "function") {
      try {
        var ro = new ResizeObserver(scheduleMeasure);
        if (document.body) ro.observe(document.body);
        ro.observe(document.documentElement);
      } catch (e) {}
    }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    setTimeout(boot, 0);
  }
  window.addEventListener("load", scheduleMeasure, { once: true });
})();`;
}

/**
 * Full HTML document for the sandbox: strict CSP, DNS prefetch off, Helm theme tokens,
 * nonce-checked bridge, then the sanitized markup. Throws if the document exceeds 2 MB.
 */
export function buildSandboxDocument({
  html,
  initialData,
  nonce,
  theme,
}: {
  html: string;
  initialData?: unknown;
  nonce: string;
  theme?: SandboxThemeSnapshot;
}): string {
  if (html.length > MAX_SANDBOX_DOC_BYTES) {
    throw new Error(`View HTML exceeds the ${Math.floor(MAX_SANDBOX_DOC_BYTES / 1024)} KB size limit.`);
  }
  const snapshot = theme ?? readHelmSandboxTheme();
  const { headHtml, bodyHtml } = sanitizeSandboxHtml(html);
  const doc = `<!doctype html>
<html data-theme="${snapshot.theme}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}">
<meta http-equiv="x-dns-prefetch-control" content="off">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style id="helm-sandbox-theme">${sandboxThemeCss(snapshot)}</style>
<script>${bridgeScript(nonce, initialData, snapshot.theme)}</script>
${headHtml}
</head><body>
${bodyHtml}
</body></html>`;
  if (doc.length > MAX_SANDBOX_DOC_BYTES + 65_536) {
    throw new Error(`View payload exceeds the ${Math.floor(MAX_SANDBOX_DOC_BYTES / 1024)} KB size limit.`);
  }
  return doc;
}

/* ------------------------------ view safety gates ------------------------------ */

const SPAM_IGNORE_LIMIT = 2;

export interface PendingLinkRequest {
  href: string;
  host: string;
}

export function parseLinkHost(href: string): string {
  try {
    return new URL(href).host;
  } catch {
    return href;
  }
}

export interface ViewLinkGate {
  request(rawUrl: string): { kind: "invalid" } | { kind: "ignored" } | { kind: "prompt"; link: PendingLinkRequest };
  confirm(): string | undefined;
  cancel(): void;
  noteUserClick(): void;
  pending(): PendingLinkRequest | null;
  isMuted(): boolean;
}

/**
 * Enforces the link-opening rule for untrusted views:
 * - A view never opens an address by itself.
 * - At most one address waits for confirmation at a time.
 * - After Open or Cancel, the view may ask again at most after the person's own click into the view.
 * - A view that keeps asking without waiting is muted and ignored.
 */
export function createViewLinkGate(): ViewLinkGate {
  let current: PendingLinkRequest | null = null;
  let awaitingClick = false;
  let ignoredCount = 0;
  let muted = false;

  return {
    request(rawUrl: string) {
      const href = safePublicWebUrl(rawUrl);
      if (!href) return { kind: "invalid" };
      if (muted) return { kind: "ignored" };
      if (current !== null || awaitingClick) {
        ignoredCount += 1;
        if (ignoredCount >= SPAM_IGNORE_LIMIT) muted = true;
        return { kind: "ignored" };
      }
      current = { href, host: parseLinkHost(href) };
      return { kind: "prompt", link: current };
    },
    confirm() {
      if (!current) return undefined;
      const href = current.href;
      current = null;
      awaitingClick = true;
      return href;
    },
    cancel() {
      if (!current) return;
      current = null;
      awaitingClick = true;
    },
    noteUserClick() {
      if (!muted && current === null) awaitingClick = false;
    },
    pending: () => current,
    isMuted: () => muted,
  };
}

export interface ViewDraftGate {
  request(rawText: string): { kind: "invalid" } | { kind: "ignored" } | { kind: "draft"; text: string };
  noteUserClick(): void;
  isMuted(): boolean;
}

/**
 * Enforces the message-drafting rule for untrusted views:
 * - A view never sends a message by itself; text is placed in the composer as a draft.
 * - At most one draft is accepted per user interaction; a view that floods drafts is muted and ignored.
 */
export function createViewDraftGate(): ViewDraftGate {
  let awaitingClick = false;
  let ignoredCount = 0;
  let muted = false;

  return {
    request(rawText: string) {
      const text = rawText.trim().slice(0, MAX_UI_MESSAGE_CHARS);
      if (!text) return { kind: "invalid" };
      if (muted) return { kind: "ignored" };
      if (awaitingClick) {
        ignoredCount += 1;
        if (ignoredCount >= SPAM_IGNORE_LIMIT) muted = true;
        return { kind: "ignored" };
      }
      awaitingClick = true;
      return { kind: "draft", text };
    },
    noteUserClick() {
      if (!muted) awaitingClick = false;
    },
    isMuted: () => muted,
  };
}

export interface PendingIssueRequest {
  /** Short plain note proposed by the view (at most 500 characters). */
  text: string;
  /** Sanitized structured fields kept for optional context (all capped within 500 characters). */
  draft: IssueDraft;
}

export interface ViewIssueGate {
  request(
    raw: unknown,
    extra?: { automationId?: string },
  ): { kind: "invalid" } | { kind: "ignored" } | { kind: "prompt"; issue: PendingIssueRequest };
  confirm(editedText: string): { text: string; draft: IssueDraft } | undefined;
  cancel(): void;
  noteUserClick(): void;
  pending(): PendingIssueRequest | null;
  isMuted(): boolean;
}

function normalizeViewIssueText(raw: unknown, extra?: { automationId?: string }): PendingIssueRequest | undefined {
  let title = "";
  let description = "";
  const draft: IssueDraft = {};
  if (typeof raw === "string") {
    description = raw.replace(/\s+/g, " ").trim();
  } else if (isRecord(raw)) {
    for (const key of DRAFT_KEYS) {
      if (typeof raw[key] === "string") {
        const cleaned = (raw[key] as string).replace(/\s+/g, " ").trim();
        if (cleaned) (draft as Record<string, string>)[key] = cleaned.slice(0, key === "description" ? MAX_VIEW_ISSUE_CHARS : 200);
      }
    }
    title = draft.title ?? "";
    description = draft.description ?? "";
  }
  if (extra?.automationId) draft.automationId = extra.automationId;
  const combined = title && description && title !== description
    ? `${title}: ${description}`
    : (description || title);
  const text = combined.trim().slice(0, MAX_VIEW_ISSUE_CHARS);
  if (!text) return undefined;
  if (draft.title) draft.title = draft.title.slice(0, Math.min(200, MAX_VIEW_ISSUE_CHARS));
  if (draft.description) draft.description = draft.description.slice(0, MAX_VIEW_ISSUE_CHARS);
  return { text, draft };
}

/**
 * Enforces the issue-reporting rule for untrusted views:
 * - A view never files or sends an issue report by itself.
 * - It proposes at most 500 characters into Helm's own "Tell the owner" line, which the person reads, edits, and sends.
 * - At most one note waits at a time; after Send or Cancel, the view may propose another at most after the person's own click.
 * - A view that keeps calling `flagIssue` without waiting is muted and ignored.
 */
export function createViewIssueGate(): ViewIssueGate {
  let current: PendingIssueRequest | null = null;
  let awaitingClick = false;
  let ignoredCount = 0;
  let muted = false;

  return {
    request(raw, extra) {
      const normalized = normalizeViewIssueText(raw, extra);
      if (!normalized) return { kind: "invalid" };
      if (muted) return { kind: "ignored" };
      if (current !== null || awaitingClick) {
        ignoredCount += 1;
        if (ignoredCount >= SPAM_IGNORE_LIMIT) muted = true;
        return { kind: "ignored" };
      }
      current = normalized;
      return { kind: "prompt", issue: current };
    },
    confirm(editedText: string) {
      if (!current) return undefined;
      const text = editedText.trim().slice(0, MAX_VIEW_ISSUE_CHARS);
      if (!text) return undefined;
      const draft: IssueDraft = {
        ...current.draft,
        title: (current.draft.title || text).slice(0, 200),
        description: text,
      };
      current = null;
      awaitingClick = true;
      return { text, draft };
    },
    cancel() {
      if (!current) return;
      current = null;
      awaitingClick = true;
    },
    noteUserClick() {
      if (!muted && current === null) awaitingClick = false;
    },
    pending: () => current,
    isMuted: () => muted,
  };
}

/* ------------------------------ parent-side bridge ------------------------------ */

interface WindowLike { postMessage(message: unknown, targetOrigin: string): void }

export interface SandboxBridgeOptions {
  nonce: string;
  automationId?: string;
  api?: Pick<HubAutomationsApi, "automationsRunUiAction" | "automationsRenderUi">;
  /** The frame's `contentWindow`; messages from any other source are ignored. */
  getFrame: () => WindowLike | null | undefined;
  /** Current render params (sent along with automation actions). */
  getParams?: () => Record<string, unknown>;
  /** Current Helm theme + display mode for MCP Apps `hostContext`. */
  getTheme?: () => SandboxThemeSnapshot;
  getDisplayMode?: () => SandboxDisplayMode;
  maxHeight?: number;
  /** Tool call arguments & result forwarded to MCP Apps after `ui/notifications/initialized`. */
  getToolInput?: () => Record<string, unknown> | undefined;
  getToolResult?: () => unknown;
  /** Whether the frame has declared actions/tools it may ask Helm to invoke. */
  hasTools?: boolean;
  /** Shared link-confirmation gate (optional; created per bridge if omitted). */
  linkGate?: ViewLinkGate;
  /** Shared draft-message gate (optional; created per bridge if omitted). */
  draftGate?: ViewDraftGate;
  /** Shared issue-report gate (optional; created per bridge if omitted). */
  issueGate?: ViewIssueGate;
  /** Chat / MCP Apps action callback (MUST enforce allowlist + parent confirmation on non-read-only!). */
  onToolCall?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Optional refresh callback for app code parts (`window.helmApp.refresh()`). */
  onRefresh?: (params: Record<string, unknown>) => Promise<unknown>;
  onShellReady?: () => void;
  onBooted?: () => void;
  onPong?: (id: string | number) => void;
  onRuntimeError?: (message: string) => void;
  onSizeChange?: (size: { width?: number; height: number }) => void;
  /** Called to show Helm's own "Open this address?" bar — NEVER opens the URL directly. */
  onLinkRequest?: (link: PendingLinkRequest) => void;
  /** Called to place text in the chat composer as a draft — NEVER sends a message directly. */
  onDraftMessage?: (text: string) => void;
  onDisplayModeChange?: (mode: SandboxDisplayMode) => SandboxDisplayMode | void;
  onModelContext?: (ctx: { content?: unknown; structuredContent?: Record<string, unknown> }) => void;
  onLog?: (level: string, data: unknown) => void;
  onResult?: (result: AutomationUiRenderResult, params?: Record<string, unknown>) => void;
  onToast?: (message: string) => void;
  /** Called to pre-fill Helm's own "Tell the owner" line (<= 500 chars) — NEVER sends the report directly. */
  onIssueRequest?: (issue: PendingIssueRequest) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Deep-copy untrusted JSON-ish data from the frame (drops functions / cycles, caps the size). */
function plainJson(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return {};
  try {
    const text = JSON.stringify(value);
    if (text === undefined || text.length > MAX_MESSAGE_BYTES) return undefined;
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

const DRAFT_KEYS = ["kind", "severity", "title", "description", "automationId", "runId", "mcpServerId", "mcpTool"] as const;

/** Result shape the frame receives for automations: new data plus telemetry, never HTML. */
const frameResult = (result: AutomationUiRenderResult) => ({
  data: result.initialData ?? null, telemetry: result.telemetry, durationMs: result.durationMs, error: result.error ?? null,
});

function buildHostContext(options: SandboxBridgeOptions) {
  const snapshot = options.getTheme?.() ?? readHelmSandboxTheme();
  const displayMode = options.getDisplayMode?.() ?? "inline";
  return {
    theme: snapshot.theme,
    styles: { variables: snapshot.mcpVars },
    displayMode,
    availableDisplayModes: ["inline", "fullscreen"],
    containerDimensions: displayMode === "fullscreen"
      ? { maxHeight: 2000 }
      : { maxHeight: options.maxHeight ?? CHAT_UI_MAX_HEIGHT },
    platform: "desktop" as const,
    locale: typeof navigator !== "undefined" ? navigator.language : "en-US",
  };
}

/**
 * Parent-side `message` handler for both `window.helmApp` (nonce-checked) and
 * MCP Apps JSON-RPC 2.0 (`io.modelcontextprotocol/ui`).
 * Returns `"ignored"` (not from our frame), `"rejected"` (bad nonce / malformed / disallowed),
 * or `"handled"`.
 */
export function createSandboxBridge(options: SandboxBridgeOptions) {
  const linkGate = options.linkGate ?? createViewLinkGate();
  const draftGate = options.draftGate ?? createViewDraftGate();
  const issueGate = options.issueGate ?? createViewIssueGate();
  const postToFrame = (message: unknown) => {
    options.getFrame()?.postMessage(message, "*");
  };
  const replyHelm = (id: unknown, body: { ok: true; result?: unknown } | { ok: false; error: string }) => {
    postToFrame({ __helmAppReply: true, nonce: options.nonce, id, ...body });
  };
  const replyRpc = (id: string | number | null | undefined, result: unknown) => {
    if (id === undefined) return;
    postToFrame({ jsonrpc: "2.0", id, result });
  };
  const replyRpcError = (id: string | number | null | undefined, code: number, message: string) => {
    if (id === undefined) return;
    postToFrame({ jsonrpc: "2.0", id, error: { code, message } });
  };

  async function invokeTool(actionName: string, rawArgs: Record<string, unknown>): Promise<unknown> {
    // Strip any spoofed confirmation fields from the untrusted frame.
    const args: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawArgs)) {
      if (k === "__helmConfirmed" || k === "confirmed") continue;
      args[k] = v;
    }
    if (options.onToolCall) {
      return options.onToolCall(actionName, args);
    }
    if (options.api && options.automationId) {
      const params = options.getParams?.() ?? {};
      const result = await options.api.automationsRunUiAction({ id: options.automationId, action: actionName, payload: args, params });
      options.onResult?.(result, params);
      if (result.error) throw new Error(result.error);
      return frameResult(result);
    }
    throw new Error("Actions are not enabled on this view.");
  }

  return async function handleMessage(event: { source: unknown; data: unknown }): Promise<"ignored" | "rejected" | "handled"> {
    const frame = options.getFrame();
    if (!frame || event.source !== frame) return "ignored";
    const data = event.data;
    if (!isRecord(data)) return "ignored";

    // 1. Static shell bootstrap
    if (data.__helmAppShell === "ready") {
      options.onShellReady?.();
      return "handled";
    }

    // 2. Nonce-authenticated window.helmApp bridge
    if (data.__helmApp === true) {
      if (data.nonce !== options.nonce || typeof data.id !== "number") return "rejected";
      const { id } = data;
      try {
        switch (data.type) {
          case "booted":
            options.onBooted?.();
            return "handled";
          case "runtimeError": {
            const msg = typeof data.message === "string" ? data.message.slice(0, 500) : "Script error";
            options.onRuntimeError?.(msg);
            return "handled";
          }
          case "callAction": {
            const payload = plainJson(data.payload);
            if (typeof data.action !== "string" || !data.action.trim() || data.action.length > 200 || !payload) {
              replyHelm(id, { ok: false, error: "Invalid action." });
              return "rejected";
            }
            const result = await invokeTool(data.action, payload);
            replyHelm(id, { ok: true, result });
            return "handled";
          }
          case "refresh": {
            const params = plainJson(data.params);
            if (!params) { replyHelm(id, { ok: false, error: "Invalid params." }); return "rejected"; }
            if (options.onRefresh) {
              const result = await options.onRefresh(params);
              replyHelm(id, { ok: true, result });
              return "handled";
            }
            if (!options.api || !options.automationId) {
              replyHelm(id, { ok: false, error: "Refresh is not supported here." });
              return "rejected";
            }
            const result = await options.api.automationsRenderUi({ id: options.automationId, params });
            options.onResult?.(result, params);
            replyHelm(id, result.error ? { ok: false, error: result.error } : { ok: true, result: frameResult(result) });
            return "handled";
          }
          case "toast": {
            const message = typeof data.message === "string" ? data.message.slice(0, 300) : "";
            if (message) options.onToast?.(message);
            replyHelm(id, { ok: true });
            return "handled";
          }
          case "flagIssue": {
            if (!options.onIssueRequest) {
              replyHelm(id, { ok: false, error: "Reporting issues is not enabled here." });
              return "rejected";
            }
            const raw = typeof data.draft === "string" ? data.draft : (plainJson(data.draft) ?? {});
            const outcome = issueGate.request(raw, options.automationId ? { automationId: options.automationId } : undefined);
            if (outcome.kind === "invalid") {
              replyHelm(id, { ok: false, error: "Issue note is empty." });
              return "rejected";
            }
            if (outcome.kind === "ignored") {
              replyHelm(id, { ok: false, error: "Issue report request ignored." });
              return "ignored";
            }
            options.onIssueRequest(outcome.issue);
            replyHelm(id, { ok: true, result: { pending: true } });
            return "handled";
          }
          case "openLink": {
            const rawUrl = typeof data.url === "string" ? data.url : "";
            const outcome = linkGate.request(rawUrl);
            if (outcome.kind === "invalid") {
              replyHelm(id, { ok: false, error: "Only http and https links are allowed." });
              return "rejected";
            }
            if (outcome.kind === "ignored") {
              replyHelm(id, { ok: false, error: "Link request ignored." });
              return "ignored";
            }
            options.onLinkRequest?.(outcome.link);
            replyHelm(id, { ok: true, result: { pending: true } });
            return "handled";
          }
          case "sendMessage": {
            const rawText = typeof data.text === "string" ? data.text : "";
            if (!options.onDraftMessage) {
              replyHelm(id, { ok: false, error: "Drafting messages is not enabled here." });
              return "rejected";
            }
            const outcome = draftGate.request(rawText);
            if (outcome.kind === "invalid") {
              replyHelm(id, { ok: false, error: "Message text is empty." });
              return "rejected";
            }
            if (outcome.kind === "ignored") {
              replyHelm(id, { ok: false, error: "Message draft request ignored." });
              return "ignored";
            }
            options.onDraftMessage(outcome.text);
            replyHelm(id, { ok: true, result: { drafted: true } });
            return "handled";
          }
          default:
            replyHelm(id, { ok: false, error: "Unknown bridge call." });
            return "rejected";
        }
      } catch (error) {
        replyHelm(id, { ok: false, error: errorText(error) });
        return "handled";
      }
    }

    // 3. MCP Apps JSON-RPC 2.0 (`io.modelcontextprotocol/ui`)
    if (data.jsonrpc !== "2.0") return "ignored";

    // Pong response to host's hang-detection ping
    if (data.method === undefined && (typeof data.id === "string" || typeof data.id === "number") && "result" in data) {
      options.onPong?.(data.id);
      return "handled";
    }

    if (typeof data.method !== "string") return "rejected";
    const id = typeof data.id === "string" || typeof data.id === "number" ? data.id : undefined;
    const params = isRecord(data.params) ? data.params : {};

    try {
      switch (data.method) {
        case "ui/initialize":
        case "initialize": {
          options.onBooted?.();
          replyRpc(id, {
            protocolVersion: MCP_APPS_PROTOCOL_VERSION,
            hostInfo: { name: "helm", version: "0.1.0" },
            hostCapabilities: {
              openLinks: {},
              logging: {},
              ...(options.hasTools || options.onToolCall || options.api ? { serverTools: { listChanged: false } } : {}),
              sandbox: { csp: {} },
            },
            hostContext: buildHostContext(options),
          });
          return "handled";
        }
        case "ui/notifications/initialized": {
          options.onBooted?.();
          const toolInput = options.getToolInput?.();
          if (toolInput !== undefined) {
            postToFrame({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: toolInput } });
          }
          const toolResult = options.getToolResult?.();
          if (toolResult !== undefined) {
            postToFrame({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: toolResult });
          }
          return "handled";
        }
        case "ping": {
          replyRpc(id, {});
          return "handled";
        }
        case "ui/notifications/size-changed": {
          const height = typeof params.height === "number" && Number.isFinite(params.height) ? Math.round(params.height) : undefined;
          const width = typeof params.width === "number" && Number.isFinite(params.width) ? Math.round(params.width) : undefined;
          if (height !== undefined && height > 0) {
            options.onSizeChange?.({ height, ...(width !== undefined && width > 0 ? { width } : {}) });
            return "handled";
          }
          return "rejected";
        }
        case "tools/call": {
          const name = typeof params.name === "string" ? params.name.trim() : "";
          const rawArgs = plainJson(params.arguments);
          if (!name || name.length > 200 || !rawArgs) {
            replyRpcError(id, -32602, "Invalid tools/call parameters.");
            return "rejected";
          }
          const result = await invokeTool(name, rawArgs);
          // Wrap into standard MCP CallToolResult if not already shaped like one
          const callResult = isRecord(result) && Array.isArray(result.content)
            ? result
            : { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result ?? null) }], structuredContent: result };
          replyRpc(id, callResult);
          return "handled";
        }
        case "ui/open-link": {
          const rawUrl = typeof params.url === "string" ? params.url : "";
          const outcome = linkGate.request(rawUrl);
          if (outcome.kind === "invalid") {
            replyRpcError(id, -32000, "Invalid URL: only http and https links are permitted.");
            return "rejected";
          }
          if (outcome.kind === "ignored") {
            replyRpcError(id, -32000, "Link request ignored.");
            return "ignored";
          }
          options.onLinkRequest?.(outcome.link);
          replyRpc(id, { pending: true });
          return "handled";
        }
        case "ui/message": {
          const content = isRecord(params.content) ? params.content : undefined;
          const rawText = content?.type === "text" && typeof content.text === "string" ? content.text : "";
          if (params.role !== "user" || !rawText.trim()) {
            replyRpcError(id, -32602, "Invalid message format: expected role \"user\" with text content.");
            return "rejected";
          }
          if (!options.onDraftMessage) {
            replyRpcError(id, -32000, "Message drafting is not enabled here.");
            return "rejected";
          }
          const outcome = draftGate.request(rawText);
          if (outcome.kind === "invalid") {
            replyRpcError(id, -32602, "Message text is empty.");
            return "rejected";
          }
          if (outcome.kind === "ignored") {
            replyRpcError(id, -32000, "Message draft request ignored.");
            return "ignored";
          }
          options.onDraftMessage(outcome.text);
          replyRpc(id, { drafted: true });
          return "handled";
        }
        case "ui/request-display-mode": {
          const reqMode = params.mode;
          if (reqMode !== "inline" && reqMode !== "fullscreen") {
            const current = options.getDisplayMode?.() ?? "inline";
            replyRpc(id, { mode: current });
            return "handled";
          }
          const next = options.onDisplayModeChange?.(reqMode) ?? (options.getDisplayMode?.() ?? "inline");
          replyRpc(id, { mode: next });
          return "handled";
        }
        case "ui/update-model-context": {
          const content = params.content;
          const structuredContent = params.structuredContent !== undefined ? plainJson(params.structuredContent) : undefined;
          options.onModelContext?.({
            ...(content !== undefined ? { content } : {}),
            ...(structuredContent ? { structuredContent } : {}),
          });
          replyRpc(id, {});
          return "handled";
        }
        case "notifications/message": {
          const level = typeof params.level === "string" ? params.level : "info";
          options.onLog?.(level, params.data);
          return "handled";
        }
        default: {
          replyRpcError(id, -32601, `Unsupported method "${data.method}".`);
          return "rejected";
        }
      }
    } catch (error) {
      replyRpcError(id, -32000, errorText(error));
      return "handled";
    }
  };
}

/* ------------------------------ component ------------------------------ */

export interface AppSandboxFrameProps {
  /** Stable identifier (automation id or `ChatUiId`). */
  automationId: string;
  automationName?: string;
  html: string;
  initialData?: unknown;
  /** Automation API (for `uiMode: "sandbox"` automations). */
  api?: Pick<HubAutomationsApi, "automationsRunUiAction" | "automationsRenderUi">;
  params?: Record<string, unknown>;
  /** Chat UI / MCP Apps mode options. */
  autoHeight?: boolean;
  initialHeight?: number;
  minHeight?: number;
  maxHeight?: number;
  displayMode?: SandboxDisplayMode;
  toolInput?: Record<string, unknown>;
  toolResult?: unknown;
  hasTools?: boolean;
  /** Override watchdog timings (mainly for tests). */
  bootTimeoutMs?: number;
  pingIntervalMs?: number;
  hangTimeoutMs?: number;
  className?: string;
  onToolCall?: SandboxBridgeOptions["onToolCall"];
  onRefresh?: SandboxBridgeOptions["onRefresh"];
  /** Invoked ONLY after the user clicks Helm's own "Open" button. Defaults to `openExternal`. */
  onOpenLink?: (url: string) => void | Promise<void>;
  /** Invoked to place text into the chat composer as a draft (never auto-sent). */
  onDraftMessage?: (text: string) => void;
  onDisplayModeChange?: SandboxBridgeOptions["onDisplayModeChange"];
  onModelContext?: SandboxBridgeOptions["onModelContext"];
  onError?: (message: string) => void;
  onHeightChange?: (height: number) => void;
  onResult?: SandboxBridgeOptions["onResult"];
  onToast?: SandboxBridgeOptions["onToast"];
  /** Invoked ONLY after the user reads/edits Helm's own "Tell the owner" line and clicks Send. */
  onFlagIssue?: (draft: IssueDraft) => void;
}

export function AppSandboxFrame({
  automationId,
  automationName,
  html,
  initialData,
  api,
  params,
  autoHeight = false,
  initialHeight,
  minHeight = CHAT_UI_MIN_HEIGHT,
  maxHeight = CHAT_UI_MAX_HEIGHT,
  displayMode = "inline",
  toolInput,
  toolResult,
  hasTools = false,
  bootTimeoutMs = 5_000,
  pingIntervalMs = 3_500,
  hangTimeoutMs = 2_500,
  className,
  onToolCall,
  onRefresh,
  onOpenLink,
  onDraftMessage,
  onDisplayModeChange,
  onModelContext,
  onError,
  onHeightChange,
  onResult,
  onToast,
  onFlagIssue,
}: AppSandboxFrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  // A fresh nonce per document: a reload never accepts the previous document's messages.
  const nonce = useMemo(() => newSandboxNonce(), [html]);
  const clampHeight = (h: number) =>
    displayMode === "fullscreen" ? Math.max(minHeight, h) : Math.max(minHeight, Math.min(maxHeight, h));
  const [height, setHeight] = useState<number>(() =>
    autoHeight ? clampHeight(initialHeight ?? 240) : (initialHeight ?? 560),
  );
  const [failed, setFailed] = useState(false);
  const [pendingLink, setPendingLink] = useState<PendingLinkRequest | null>(null);
  const [pendingIssue, setPendingIssue] = useState<PendingIssueRequest | null>(null);
  const [issueText, setIssueText] = useState("");
  const linkGateRef = useRef<ViewLinkGate>(createViewLinkGate());
  const draftGateRef = useRef<ViewDraftGate>(createViewDraftGate());
  const issueGateRef = useRef<ViewIssueGate>(createViewIssueGate());

  const latest = useRef({
    params, onResult, onToast, onFlagIssue, initialData, toolInput, toolResult,
    onToolCall, onRefresh, onOpenLink, onDraftMessage, onDisplayModeChange, onModelContext, onError, onHeightChange,
    displayMode, minHeight, maxHeight, autoHeight,
  });
  latest.current = {
    params, onResult, onToast, onFlagIssue, initialData, toolInput, toolResult,
    onToolCall, onRefresh, onOpenLink, onDraftMessage, onDisplayModeChange, onModelContext, onError, onHeightChange,
    displayMode, minHeight, maxHeight, autoHeight,
  };

  const delivered = useRef(false);
  const loadCount = useRef(0);
  const booted = useRef(false);
  const pendingPing = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);

  // Push live data updates into an already-loaded sandbox frame without reloading.
  useEffect(() => {
    const win = frame.current?.contentWindow;
    if (!win || !delivered.current) return;
    win.postMessage({ __helmAppData: true, nonce, data: initialData }, "*");
  }, [initialData, nonce]);

  // Sync displayMode changes to the running frame.
  useEffect(() => {
    const win = frame.current?.contentWindow;
    if (!win || !delivered.current) return;
    win.postMessage({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: {
        displayMode,
        containerDimensions: displayMode === "fullscreen" ? { maxHeight: 2000 } : { maxHeight },
      },
    }, "*");
  }, [displayMode, maxHeight]);

  // Pre-check huge documents before mounting the iframe.
  useEffect(() => {
    setFailed(false);
    setPendingLink(null);
    setPendingIssue(null);
    setIssueText("");
    linkGateRef.current = createViewLinkGate();
    draftGateRef.current = createViewDraftGate();
    issueGateRef.current = createViewIssueGate();
    if (html.length > MAX_SANDBOX_DOC_BYTES) {
      setFailed(true);
      latest.current.onError?.(`View HTML exceeds the ${Math.floor(MAX_SANDBOX_DOC_BYTES / 1024)} KB size limit.`);
    }
  }, [html]);

  const confirmPendingLink = useCallback(() => {
    const href = linkGateRef.current.confirm();
    setPendingLink(null);
    if (!href) return;
    if (latest.current.onOpenLink) void latest.current.onOpenLink(href);
    else void openExternal(href).catch(() => undefined);
  }, []);

  const cancelPendingLink = useCallback(() => {
    linkGateRef.current.cancel();
    setPendingLink(null);
  }, []);

  const confirmPendingIssue = useCallback(() => {
    const confirmed = issueGateRef.current.confirm(issueText);
    if (!confirmed) return;
    setPendingIssue(null);
    setIssueText("");
    latest.current.onFlagIssue?.(confirmed.draft);
  }, [issueText]);

  const cancelPendingIssue = useCallback(() => {
    issueGateRef.current.cancel();
    setPendingIssue(null);
    setIssueText("");
  }, []);

  useEffect(() => {
    if (failed) return;
    delivered.current = false;
    loadCount.current = 0;
    booted.current = false;
    let bootTimer: ReturnType<typeof setTimeout> | undefined;
    let pingInterval: ReturnType<typeof setInterval> | undefined;
    let pingSeq = 0;

    const clearWatchdogs = () => {
      if (bootTimer) { clearTimeout(bootTimer); bootTimer = undefined; }
      if (pingInterval) { clearInterval(pingInterval); pingInterval = undefined; }
      if (pendingPing.current) { clearTimeout(pendingPing.current.timer); pendingPing.current = null; }
    };

    const failFrame = (reason: string) => {
      clearWatchdogs();
      setFailed(true);
      latest.current.onError?.(reason);
    };

    // One boot deadline from mount covering both shell load (`ready`) and view boot (`booted`/`ui/initialize`).
    if (bootTimeoutMs > 0) {
      bootTimer = setTimeout(() => {
        if (!booted.current) failFrame("The view stopped responding while loading.");
      }, bootTimeoutMs);
    }

    const startPingLoop = () => {
      if (pingInterval || pingIntervalMs <= 0) return;
      pingInterval = setInterval(() => {
        const win = frame.current?.contentWindow;
        if (!win || !delivered.current || pendingPing.current) return;
        const id = `helm-ping-${++pingSeq}`;
        const timer = setTimeout(() => {
          pendingPing.current = null;
          failFrame("The view stopped responding.");
        }, hangTimeoutMs);
        pendingPing.current = { id, timer };
        win.postMessage({ jsonrpc: "2.0", id, method: "ping" }, "*");
      }, pingIntervalMs);
    };

    const handle = createSandboxBridge({
      nonce,
      automationId,
      api,
      hasTools,
      maxHeight,
      linkGate: linkGateRef.current,
      draftGate: draftGateRef.current,
      issueGate: issueGateRef.current,
      getFrame: () => frame.current?.contentWindow,
      getParams: () => latest.current.params ?? {},
      getTheme: () => readHelmSandboxTheme(),
      getDisplayMode: () => latest.current.displayMode,
      getToolInput: () => latest.current.toolInput,
      getToolResult: () => latest.current.toolResult,
      ...(onToolCall ? { onToolCall: (name: string, args: Record<string, unknown>) => latest.current.onToolCall!(name, args) } : {}),
      ...(onRefresh ? { onRefresh: (refreshParams: Record<string, unknown>) => latest.current.onRefresh!(refreshParams) } : {}),
      onShellReady: () => {
        if (delivered.current) {
          failFrame("The view attempted to navigate away.");
          return;
        }
        delivered.current = true;
        try {
          const doc = buildSandboxDocument({
            html,
            initialData: latest.current.initialData,
            nonce,
            theme: readHelmSandboxTheme(),
          });
          frame.current?.contentWindow?.postMessage({ __helmAppHost: "render", doc }, "*");
        } catch (err) {
          failFrame(errorText(err));
        }
      },
      onBooted: () => {
        booted.current = true;
        if (bootTimer) { clearTimeout(bootTimer); bootTimer = undefined; }
        startPingLoop();
      },
      onPong: (id) => {
        if (pendingPing.current && pendingPing.current.id === String(id)) {
          clearTimeout(pendingPing.current.timer);
          pendingPing.current = null;
        }
      },
      onRuntimeError: (message) => failFrame(message),
      onSizeChange: ({ height: nextH }) => {
        if (!latest.current.autoHeight) return;
        const clamped = latest.current.displayMode === "fullscreen"
          ? Math.max(latest.current.minHeight, nextH)
          : Math.max(latest.current.minHeight, Math.min(latest.current.maxHeight, nextH));
        setHeight(clamped);
        latest.current.onHeightChange?.(clamped);
      },
      onLinkRequest: (link) => setPendingLink(link),
      ...(onDraftMessage ? { onDraftMessage: (text: string) => latest.current.onDraftMessage?.(text) } : {}),
      onDisplayModeChange: (mode) => latest.current.onDisplayModeChange?.(mode),
      onModelContext: (ctx) => latest.current.onModelContext?.(ctx),
      onResult: (result, used) => latest.current.onResult?.(result, used),
      onToast: (message) => latest.current.onToast?.(message),
      ...(onFlagIssue ? { onIssueRequest: (issue) => { setPendingIssue(issue); setIssueText(issue.text); } } : {}),
    });

    const listener = (event: MessageEvent) => { void handle(event); };
    window.addEventListener("message", listener);

    // Detect real parent-side focus transfer into the sandbox iframe (cannot be forged by frame JS).
    const onWindowBlur = () => {
      if (typeof document !== "undefined" && document.activeElement === frame.current) {
        linkGateRef.current.noteUserClick();
        draftGateRef.current.noteUserClick();
        issueGateRef.current.noteUserClick();
      }
    };
    window.addEventListener("blur", onWindowBlur);

    // Push live dark/light theme changes into the open sandbox frame immediately.
    let themeObserver: MutationObserver | undefined;
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined" && document.documentElement) {
      themeObserver = new MutationObserver(() => {
        const win = frame.current?.contentWindow;
        if (!win || !delivered.current) return;
        const snapshot = readHelmSandboxTheme();
        win.postMessage({ __helmAppTheme: true, nonce, theme: snapshot.theme, css: sandboxThemeCss(snapshot) }, "*");
        win.postMessage({
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { theme: snapshot.theme, styles: { variables: snapshot.mcpVars } },
        }, "*");
      });
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-browser-tab"] });
    }

    return () => {
      clearWatchdogs();
      themeObserver?.disconnect();
      try {
        frame.current?.contentWindow?.postMessage({ jsonrpc: "2.0", id: "helm-teardown", method: "ui/resource-teardown", params: { reason: "unmount" } }, "*");
      } catch {
        // ignore teardown errors
      }
      window.removeEventListener("message", listener);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [api, html, automationId, nonce, failed, hasTools, maxHeight, bootTimeoutMs, pingIntervalMs, hangTimeoutMs, Boolean(onDraftMessage), Boolean(onFlagIssue)]);

  if (failed) return null;

  const isFullscreen = displayMode === "fullscreen";
  const iframeEl = <iframe
    ref={frame}
    key={nonce}
    title={`${automationName ?? automationId} (sandboxed)`}
    src={SANDBOX_SHELL_URL}
    sandbox={SANDBOX_FLAGS}
    allow={SANDBOX_ALLOW}
    referrerPolicy="no-referrer"
    loading="eager"
    data-app-sandbox={automationId}
    onLoad={() => {
      loadCount.current += 1;
      // `document.close()` inside `app-sandbox.html` can trigger a load event right as the
      // injected document finishes parsing; only an `onLoad` *after* boot indicates navigation.
      if (booted.current && loadCount.current > 2) {
        setFailed(true);
        latest.current.onError?.("The view attempted to navigate away.");
      }
    }}
    className={cx(
      className ?? "block w-full rounded-xl border border-line bg-surface",
      (pendingLink || pendingIssue) && !className && "rounded-b-none border-b-0",
      isFullscreen && "min-h-0 flex-1",
    )}
    style={isFullscreen ? { width: "100%", height: "100%", minHeight } : { width: "100%", height }}
  />;

  return (
    <div
      className={cx("@container flex w-full min-w-0 flex-col", isFullscreen && "h-full min-h-0")}
      data-app-sandbox-wrap={automationId}
    >
      {iframeEl}
      {pendingLink && (
        <div
          role="region"
          aria-label="Open external address confirmation"
          data-sandbox-link-confirm
          className={cx(
            "flex flex-col gap-2.5 border-t border-line bg-field px-3.5 py-2.5 text-xs @min-[480px]:flex-row @min-[480px]:items-start @min-[480px]:justify-between @min-[480px]:gap-3 @min-[480px]:py-2",
            !className && "rounded-b-xl border-x border-b border-line",
          )}
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <ExternalLink size={13} aria-hidden className="mt-0.5 shrink-0 text-fg-3" />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                <span className="font-medium text-fg">Open this address?</span>
                <span className="font-medium text-fg-2 break-all" data-sandbox-link-host>{pendingLink.host}</span>
              </div>
              <p
                className="max-h-28 overflow-y-auto font-mono text-[11px] leading-snug text-fg-2 break-all [overflow-wrap:anywhere] selectable"
                data-sandbox-link-url
              >
                {pendingLink.href}
              </p>
            </div>
          </div>
          <div className="flex w-full shrink-0 items-center justify-end gap-2 @min-[480px]:w-auto @min-[480px]:gap-1.5 @min-[480px]:self-center">
            <button
              type="button"
              className="btn h-11 min-w-[84px] px-4 text-sm @min-[480px]:h-7 @min-[480px]:min-w-0 @min-[480px]:px-2.5 @min-[480px]:text-xs"
              data-sandbox-link-cancel
              onClick={cancelPendingLink}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary h-11 min-w-[84px] px-4 text-sm @min-[480px]:h-7 @min-[480px]:min-w-0 @min-[480px]:px-2.5 @min-[480px]:text-xs"
              data-sandbox-link-open
              onClick={confirmPendingLink}
            >
              Open
            </button>
          </div>
        </div>
      )}
      {pendingIssue && (
        <form
          role="region"
          aria-label="Tell the owner"
          data-sandbox-issue-confirm
          onSubmit={(ev) => { ev.preventDefault(); confirmPendingIssue(); }}
          className={cx(
            "flex flex-col gap-2.5 border-t border-line bg-field px-3.5 py-2.5 text-xs @min-[480px]:flex-row @min-[480px]:items-center @min-[480px]:gap-3 @min-[480px]:py-2",
            !className && "rounded-b-xl border-x border-b border-line",
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Flag size={13} aria-hidden className="shrink-0 text-fg-3" />
            <span className="shrink-0 font-medium text-fg">Tell the owner</span>
            <input
              type="text"
              aria-label="Note for the owner"
              data-sandbox-issue-input
              maxLength={MAX_VIEW_ISSUE_CHARS}
              value={issueText}
              onChange={(ev) => setIssueText(ev.target.value.slice(0, MAX_VIEW_ISSUE_CHARS))}
              className="field h-8 min-w-0 flex-1 text-xs"
              placeholder="Write a short note…"
            />
          </div>
          <div className="flex w-full shrink-0 items-center justify-end gap-2 @min-[480px]:w-auto @min-[480px]:gap-1.5">
            <button
              type="button"
              className="btn h-11 min-w-[84px] px-4 text-sm @min-[480px]:h-7 @min-[480px]:min-w-0 @min-[480px]:px-2.5 @min-[480px]:text-xs"
              data-sandbox-issue-cancel
              onClick={cancelPendingIssue}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!issueText.trim()}
              className="btn btn-primary h-11 min-w-[84px] px-4 text-sm @min-[480px]:h-7 @min-[480px]:min-w-0 @min-[480px]:px-2.5 @min-[480px]:text-xs"
              data-sandbox-issue-send
            >
              Send
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
