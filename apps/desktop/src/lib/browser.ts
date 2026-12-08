import type { PodBrowserTab, WebApp } from "@helm/protocol";

/** `http(s)://pod:port` → `ws(s)://pod:port/api/browser/stream[?token=…]`. */
export function buildBrowserStreamUrl(origin: string, token?: string): string {
  const url = new URL(origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/browser/stream`;
  url.search = "";
  url.hash = "";
  const base = url.toString();
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Web App URL field: add `https://` when no scheme was typed. Returns undefined when it still is not a valid http(s) URL. */
export function normalizeWebAppUrl(input: string): string | undefined {
  const value = input.trim();
  if (!value) return undefined;
  try {
    const url = new URL(SCHEME.test(value) ? value : `https://${value}`);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Address bar input: a URL (scheme optional) navigates, anything else becomes a Google search.
 * `localhost:3000` and bare hosts with a dot count as URLs.
 */
export function normalizeAddress(input: string): string | undefined {
  const value = input.trim();
  if (!value) return undefined;
  if (SCHEME.test(value) || /^about:/i.test(value)) return value;
  const looksLikeHost = !/\s/.test(value) && (/^localhost(:\d+)?(\/|$)/i.test(value) || /^[^/\s]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(value)
    || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/.*)?$/.test(value));
  if (looksLikeHost) {
    const url = normalizeWebAppUrl(value);
    if (url) return url;
  }
  return `https://www.google.com/search?q=${encodeURIComponent(value)}`;
}

/** Hostname for compact pills (`https://app.slack.com/client` → `app.slack.com`). */
export function urlHost(value: string): string {
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

/** Pinned tabs first (stable order otherwise). */
export function sortTabs(tabs: readonly PodBrowserTab[]): PodBrowserTab[] {
  return [...tabs.filter((tab) => tab.pinned), ...tabs.filter((tab) => !tab.pinned)];
}

/** Compact reference prepended to an agent message so it knows which pod browser tab the owner means. */
export function formatMessageWithTabContext(text: string, tab?: Pick<PodBrowserTab, "tabId" | "title" | "url">, app?: Pick<WebApp, "name">): string {
  if (!tab) return text;
  return `[Browser Tab #${tab.tabId}${app ? ` (${app.name})` : ""}: ${tab.title || tab.url} — ${tab.url}]\n\n${text}`;
}

/** Short chip label: `Tab: Slack · app.slack.com`. */
export function tabContextLabel(tab: Pick<PodBrowserTab, "title" | "url">, app?: Pick<WebApp, "name">): string {
  return `Tab: ${app?.name ?? (tab.title || urlHost(tab.url))} · ${urlHost(tab.url)}`;
}

/** CDP modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8. */
export function modifierMask(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

/** Helm shortcuts that must reach the shell even while the remote browser has keyboard focus. */
export function isShellShortcut(event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
  return /^[kj,1-9]$/i.test(event.key);
}

/** Map a pointer position (CSS px within the element) to logical viewport coordinates. */
export function toViewport(clientX: number, clientY: number, rect: { left: number; top: number; width: number; height: number }, viewport: { width: number; height: number }) {
  const x = rect.width ? ((clientX - rect.left) / rect.width) * viewport.width : 0;
  const y = rect.height ? ((clientY - rect.top) / rect.height) * viewport.height : 0;
  return { x: Math.max(0, Math.min(viewport.width, Math.round(x))), y: Math.max(0, Math.min(viewport.height, Math.round(y))) };
}

export const WEB_APP_PRESETS = [
  { name: "Slack", url: "https://app.slack.com" },
  { name: "Gmail", url: "https://mail.google.com" },
  { name: "GitHub", url: "https://github.com" },
  { name: "Linear", url: "https://linear.app" },
] as const;
