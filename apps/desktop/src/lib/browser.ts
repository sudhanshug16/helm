import type { PodBrowserTab, WebApp } from "@helm/protocol";

/** `http(s)://pod:port` → `ws(s)://pod:port/api/browser/stream[?token=…]`. */
export function buildBrowserStreamUrl(origin: string, token?: string): string {
  return buildPodWsUrl(origin, "/api/browser/stream", token);
}

/** `http(s)://pod:port` → `ws(s)://pod:port/api/dictation/stream[?token=…]`. */
export function buildDictationStreamUrl(origin: string, token?: string): string {
  return buildPodWsUrl(origin, "/api/dictation/stream", token);
}

function buildPodWsUrl(origin: string, path: string, token?: string): string {
  const url = new URL(origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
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

export interface MessageTabRef { tabId: number; label: string; url: string; appName?: string }

const TAB_CONTEXT = /^\[Browser Tab #(\d+)(?: \(([^()\n]*)\))?: ([^\n]*) — (\S+)\]\n\n/;

/** Inverse of {@link formatMessageWithTabContext}: split the leading tab reference from the message body. */
export function parseMessageTabContext(content: string): { tabRef?: MessageTabRef; body: string } {
  const match = TAB_CONTEXT.exec(content);
  if (!match) return { body: content };
  const [whole, id, appName, title, url] = match as unknown as [string, string, string | undefined, string, string];
  return {
    tabRef: { tabId: Number(id), label: appName || title || urlHost(url), url, ...(appName && { appName }) },
    body: content.slice(whole.length),
  };
}

/** Stable sidebar order for Web Apps. */
export function sortWebApps(apps: readonly WebApp[]): WebApp[] {
  return [...apps].sort((a, b) => a.order - b.order || a.createdAt.localeCompare(b.createdAt));
}

/** The tab the shell is showing: the Web App's active (or main) tab in `app`, else the Browser's active (or first) non-app tab. */
export function currentTab(state: {
  section: string; browserTabs: readonly PodBrowserTab[]; activeBrowserTabId?: number; activeAppId?: string;
  activeAppTabs?: Readonly<Record<string, number>>;
}): PodBrowserTab | undefined {
  if (state.section === "app") {
    if (!state.activeAppId) return undefined;
    const appTabs = state.browserTabs.filter((tab) => tab.appId === state.activeAppId);
    const preferredId = state.activeAppTabs?.[state.activeAppId];
    return (preferredId !== undefined ? appTabs.find((tab) => tab.tabId === preferredId) : undefined) ?? appTabs[0];
  }
  if (state.section !== "browser") return undefined;
  const tabs = state.browserTabs.filter((tab) => !tab.appId);
  return tabs.find((tab) => tab.tabId === state.activeBrowserTabId) ?? sortTabs(tabs)[0];
}

/** Whether a Web App has no live tab yet (only then may opening the app auto-create / resolve one). */
export function webAppNeedsTab(tabs: readonly Pick<PodBrowserTab, "appId">[], appId: string): boolean {
  return !tabs.some((tab) => tab.appId === appId);
}

/**
 * `activeAppTabs` after `openBrowserTab` resolved a Web App tab.
 *
 * Opening an app without `newTab` resolves to its existing *main* tab, so it must never replace an
 * explicit choice of another live tab of that app (e.g. the sub-tab the user just clicked in the
 * sidebar). A brand-new tab (`newTab`), or an app with no valid current tab, selects the result.
 */
export function appTabsAfterOpen(
  activeAppTabs: Readonly<Record<string, number>>,
  input: { appId?: string; newTab?: boolean; activate?: boolean },
  tab: Pick<PodBrowserTab, "tabId">,
  tabs: readonly Pick<PodBrowserTab, "tabId" | "appId">[],
): Record<string, number> {
  const appId = input.appId;
  if (!appId || input.activate === false) return { ...activeAppTabs };
  const current = activeAppTabs[appId];
  const currentIsLive = current !== undefined && tabs.some((item) => item.tabId === current && item.appId === appId);
  if (!input.newTab && currentIsLive) return { ...activeAppTabs };
  return { ...activeAppTabs, [appId]: tab.tabId };
}

/** Focus and select the Browser address bar once it is on screen (it may mount a frame or two later). */
export function focusAddressBar(attempts = 10): void {
  if (typeof document === "undefined") return;
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Address"]');
  if (input) {
    input.focus();
    input.select();
  } else if (attempts > 0) {
    requestAnimationFrame(() => focusAddressBar(attempts - 1));
  }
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
export function isShellShortcut(event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey?: boolean }): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
  if (/^[pj,1-9]$/i.test(event.key)) return true;
  // ⌘Esc / Ctrl+Esc steps ⌘1–9 up to the global sidebar (plain Escape still goes to the page).
  if (event.key === "Escape" && !event.shiftKey) return true;
  // ⇧⌘C / Ctrl+Shift+C copies the current URL (bare ⌘C stays the page's text copy).
  if (event.shiftKey && event.key.toLowerCase() === "c") return true;
  // ⌘T new tab / ⌘W close tab / ⌘L address bar, like Chrome.
  return /^[twl]$/i.test(event.key) && !event.shiftKey;
}

/**
 * ⇧⌘C on macOS / Ctrl+Shift+C elsewhere: copy the current tab's URL, like Arc / Dia.
 * Exactly the platform modifier + Shift (no Alt, no other modifier), so bare ⌘C / Ctrl+C keeps copying selected text.
 */
export function isCopyUrlShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey?: boolean },
  mac: boolean,
): boolean {
  if (!event.shiftKey || event.altKey || event.key.toLowerCase() !== "c") return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** The URL a "copy current URL" action should put on the clipboard: none for blank / `about:blank` pages. */
export function copyableTabUrl(url: string | undefined | null): string | undefined {
  const trimmed = url?.trim();
  return trimmed && trimmed !== "about:blank" ? trimmed : undefined;
}

/** Map a pointer position (CSS px within the element) to logical viewport coordinates. */
export function toViewport(clientX: number, clientY: number, rect: { left: number; top: number; width: number; height: number }, viewport: { width: number; height: number }) {
  const x = rect.width ? ((clientX - rect.left) / rect.width) * viewport.width : 0;
  const y = rect.height ? ((clientY - rect.top) / rect.height) * viewport.height : 0;
  return { x: Math.max(0, Math.min(viewport.width, Math.round(x))), y: Math.max(0, Math.min(viewport.height, Math.round(y))) };
}

export interface WebAppPreset {
  name: string;
  url: string;
  /** Template default for "Load on startup" (true for messaging/mail apps that need live background alerts). */
  preloadOnStart?: boolean;
  /** Template default for "Silence Helm notification sound" (false when omitted). */
  silentNotifications?: boolean;
  /** Short setup guidance shown in the Add Web App modal when this template is picked. */
  hint?: string;
}

export const WEB_APP_PRESETS: readonly WebAppPreset[] = [
  {
    name: "Slack",
    url: "https://app.slack.com",
    preloadOnStart: true,
    silentNotifications: true,
    hint: "Sign in at app.slack.com — Helm keeps your workspace signed in and routes slack:// links here. Helm's notification sound is silenced by default since Slack plays its own sound.",
  },
  { name: "Gmail", url: "https://mail.google.com", preloadOnStart: true, silentNotifications: false },
  { name: "GitHub", url: "https://github.com", preloadOnStart: false, silentNotifications: false },
  { name: "Linear", url: "https://linear.app", preloadOnStart: false, silentNotifications: false },
];
