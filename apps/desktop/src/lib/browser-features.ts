import type { PodBrowserTab } from "@helm/protocol";

export type SearchEngineId = "google" | "duckduckgo" | "kagi" | "brave" | "perplexity" | "custom";

export interface SearchEngineOption {
  id: SearchEngineId;
  label: string;
  placeholder: string;
  template: string;
}

export const SEARCH_ENGINES: readonly SearchEngineOption[] = [
  { id: "google", label: "Google", placeholder: "Search Google or enter address", template: "https://www.google.com/search?q=%s" },
  { id: "duckduckgo", label: "DuckDuckGo", placeholder: "Search DuckDuckGo or enter address", template: "https://duckduckgo.com/?q=%s" },
  { id: "kagi", label: "Kagi", placeholder: "Search Kagi or enter address", template: "https://kagi.com/search?q=%s" },
  { id: "brave", label: "Brave Search", placeholder: "Search Brave or enter address", template: "https://search.brave.com/search?q=%s" },
  { id: "perplexity", label: "Perplexity", placeholder: "Ask Perplexity or enter address", template: "https://www.perplexity.ai/search?q=%s" },
  { id: "custom", label: "Custom", placeholder: "Search or enter address", template: "https://www.google.com/search?q=%s" },
];

export interface BrowserPrefs {
  searchEngine: SearchEngineId;
  customSearchUrl?: string;
  showBookmarksBar: boolean;
  restoreSession: boolean;
  /** Put inactive background tabs to sleep to free renderer & GPU memory (default true). */
  memorySaver: boolean;
  /** Idle minutes before a hidden tab is frozen via Chromium Page Lifecycle (0 = off, default 5). */
  freezeAfterMinutes: number;
  /** Idle minutes before a background tab is discarded/put to sleep (default 15). */
  sleepAfterMinutes: number;
  /** Automatically close idle regular browser tabs and tidy idle sidebar chats (default true). */
  autoTidyTabs: boolean;
  /** Idle minutes before an inactive regular tab or unactioned sidebar chat is auto-tidied (default 60). */
  autoTidyAfterMinutes: number;
  /** Minimum number of regular browser tabs to keep open before auto-closing idle ones (default 4). */
  autoTidyMinTabs: number;
}

export const FREEZE_AFTER_OPTIONS = [0, 3, 5, 10, 15] as const;
export const SLEEP_AFTER_OPTIONS = [5, 15, 30, 60] as const;
export const AUTO_TIDY_AFTER_OPTIONS = [30, 60, 120, 240, 480] as const;
export const AUTO_TIDY_MIN_TABS_OPTIONS = [0, 2, 4, 6, 8, 10] as const;

export const DEFAULT_BROWSER_PREFS: BrowserPrefs = {
  searchEngine: "google",
  showBookmarksBar: true,
  restoreSession: true,
  memorySaver: true,
  freezeAfterMinutes: 5,
  sleepAfterMinutes: 15,
  autoTidyTabs: true,
  autoTidyAfterMinutes: 60,
  autoTidyMinTabs: 4,
};

export interface ClosedTabEntry {
  id: string;
  url: string;
  title: string;
  favIconUrl?: string;
  closedAt: string;
  /** `"wrangled"` when closed automatically after inactivity, `"manual"` when closed by the user. */
  reason: "wrangled" | "manual";
  pinned?: boolean;
}

export interface BrowserBookmark {
  id: string;
  url: string;
  title: string;
  favIconUrl?: string;
  createdAt: string;
}

export interface BrowserHistoryEntry {
  url: string;
  title: string;
  favIconUrl?: string;
  visitedAt: string;
  visitCount: number;
}

export type BrowserDownloadState = "progressing" | "completed" | "cancelled" | "interrupted";

export interface BrowserDownloadItem {
  id: string;
  filename: string;
  url: string;
  savePath: string;
  receivedBytes: number;
  totalBytes: number;
  state: BrowserDownloadState;
  paused: boolean;
  startedAt: string;
}

export interface BrowserTabMeta {
  zoomFactor: number;
  audible: boolean;
  muted: boolean;
  /** True when the tab's Chromium renderer has been discarded (or not yet loaded on lazy session restore). */
  sleeping?: boolean;
  /** True when the tab is paused via Chromium Page Lifecycle (`frozen`): 0% CPU, instant exact-state resume. */
  frozen?: boolean;
}

export interface BrowserFindResult {
  tabId: number;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export interface BrowserExtensionInfo {
  /** Runtime Chrome extension ID when loaded, or deterministic key (`bundled:ublock-origin` / path) when disabled. */
  id: string;
  /** Stable persistence key (e.g. `bundled:ublock-origin` or normalized folder path). */
  key: string;
  name: string;
  version: string;
  description: string;
  bundled: boolean;
  enabled: boolean;
  loaded: boolean;
  path: string;
  iconDataUrl?: string;
  optionsUrl?: string;
  popupUrl?: string;
  badgeText?: string;
  badgeColor?: string;
  title?: string;
  error?: string;
}

export interface OmniboxSuggestion {
  kind: "tab" | "bookmark" | "history" | "url" | "search";
  title: string;
  url: string;
  tabId?: number;
  favIconUrl?: string;
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

export function searchEngineOf(prefs?: Partial<BrowserPrefs>): SearchEngineOption {
  const id = prefs?.searchEngine ?? DEFAULT_BROWSER_PREFS.searchEngine;
  return SEARCH_ENGINES.find((item) => item.id === id) ?? SEARCH_ENGINES[0]!;
}

/** Build a search URL from a user query using the configured search engine. */
export function buildSearchUrl(query: string, prefs?: Partial<BrowserPrefs>): string {
  const engine = searchEngineOf(prefs);
  const custom = prefs?.searchEngine === "custom" ? prefs.customSearchUrl?.trim() : undefined;
  const template = custom && /^https?:\/\//i.test(custom) ? custom : engine.template;
  const encoded = encodeURIComponent(query.trim());
  return template.includes("%s") ? template.replaceAll("%s", encoded) : `${template}${encoded}`;
}

/** Normalize address bar input into a navigable URL, honoring the user's configured search engine. */
export function normalizeAddressWithPrefs(input: string, prefs?: Partial<BrowserPrefs>): string | undefined {
  const value = input.trim();
  if (!value) return undefined;
  if (SCHEME.test(value) || /^about:/i.test(value)) return value;
  const looksLikeHost = !/\s/.test(value) && (
    /^localhost(:\d+)?(\/|$)/i.test(value)
    || /^[^/\s]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(value)
    || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/.*)?$/.test(value)
  );
  if (looksLikeHost) {
    try {
      return new URL(`https://${value}`).toString();
    } catch { /* fall through to search */ }
  }
  return buildSearchUrl(value, prefs);
}

/** Rank matching open tabs, bookmarks, and history entries for the address bar omnibox. */
export function rankOmniboxSuggestions(
  rawQuery: string,
  sources: {
    tabs: readonly PodBrowserTab[];
    bookmarks: readonly BrowserBookmark[];
    history: readonly BrowserHistoryEntry[];
    prefs?: Partial<BrowserPrefs>;
  },
  limit = 7,
): OmniboxSuggestion[] {
  const query = rawQuery.trim();
  const q = query.toLowerCase();
  const out: OmniboxSuggestion[] = [];
  const seenUrls = new Set<string>();

  if (!q) {
    // When empty, show recent bookmarks + top history for quick jump.
    for (const bm of sources.bookmarks.slice(0, 3)) {
      seenUrls.add(bm.url);
      out.push({ kind: "bookmark", title: bm.title || bm.url, url: bm.url, favIconUrl: bm.favIconUrl });
    }
    for (const h of sources.history) {
      if (out.length >= limit) break;
      if (seenUrls.has(h.url)) continue;
      seenUrls.add(h.url);
      out.push({ kind: "history", title: h.title || h.url, url: h.url, favIconUrl: h.favIconUrl });
    }
    return out;
  }

  // 1. Direct URL or search suggestion at the top.
  const normalized = normalizeAddressWithPrefs(query, sources.prefs);
  const isUrlLike = SCHEME.test(query) || (!/\s/.test(query) && (/^localhost(:\d+)?(\/|$)/i.test(query) || /^[^/\s]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(query)));
  if (normalized) {
    out.push({
      kind: isUrlLike ? "url" : "search",
      title: isUrlLike ? normalized : `Search ${searchEngineOf(sources.prefs).label} for “${query}”`,
      url: normalized,
    });
  }

  const scoreText = (title: string, url: string, bonus = 0): number => {
    const t = title.toLowerCase();
    const u = url.toLowerCase();
    let score = 0;
    if (u.startsWith(q) || u.replace(/^https?:\/\/(www\.)?/, "").startsWith(q)) score += 100;
    else if (t.startsWith(q)) score += 85;
    else if (u.includes(q)) score += 60;
    else if (t.includes(q)) score += 50;
    else return 0;
    return score + bonus;
  };

  type Scored = { score: number; item: OmniboxSuggestion };
  const candidates: Scored[] = [];

  for (const tab of sources.tabs) {
    if (tab.appId || !tab.url || tab.url === "about:blank") continue;
    const score = scoreText(tab.title, tab.url, 30);
    if (score > 0) {
      candidates.push({ score, item: { kind: "tab", title: tab.title || tab.url, url: tab.url, tabId: tab.tabId, favIconUrl: tab.favIconUrl } });
    }
  }
  for (const bm of sources.bookmarks) {
    const score = scoreText(bm.title, bm.url, 20);
    if (score > 0) {
      candidates.push({ score, item: { kind: "bookmark", title: bm.title || bm.url, url: bm.url, favIconUrl: bm.favIconUrl } });
    }
  }
  for (const h of sources.history) {
    const score = scoreText(h.title, h.url, Math.min(18, h.visitCount * 2));
    if (score > 0) {
      candidates.push({ score, item: { kind: "history", title: h.title || h.url, url: h.url, favIconUrl: h.favIconUrl } });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  for (const { item } of candidates) {
    if (out.length >= limit) break;
    if (seenUrls.has(item.url) && item.kind !== "tab") continue;
    seenUrls.add(item.url);
    out.push(item);
  }
  return out;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) { val /= 1024; idx++; }
  return `${val >= 10 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

export function formatZoomPercent(factor: number): string {
  return `${Math.round((Number.isFinite(factor) && factor > 0 ? factor : 1) * 100)}%`;
}

export function isTrackableUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}
