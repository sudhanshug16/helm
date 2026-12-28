/**
 * Crash-safe local JSON storage for Helm's built-in browser:
 * bookmarks, browsing history, downloads log, session tab restore, browser prefs,
 * and enabled/custom Chrome extensions.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  DEFAULT_BROWSER_PREFS,
  isTrackableUrl,
  type BrowserBookmark,
  type BrowserDownloadItem,
  type BrowserHistoryEntry,
  type BrowserPrefs,
  type ClosedTabEntry,
} from "../src/lib/browser-features";
import { diag } from "./diagnostics";

export interface SavedSessionTab {
  url: string;
  title?: string;
  favIconUrl?: string;
  pinned: boolean;
  active: boolean;
}

export interface ExtensionRegistryFile {
  /** Bundled extension enabled overrides (e.g. `{ "bundled:ublock-origin": true }`). */
  bundledEnabled: Record<string, boolean>;
  /** User-added unpacked Chrome extension folders. */
  custom: Array<{ path: string; enabled: boolean }>;
}

const MAX_HISTORY = 2000;
/** Visits, titles and favicons change in bursts; the whole history file is rewritten at most this often. */
const HISTORY_WRITE_DELAY_MS = 2_000;
const MAX_DOWNLOADS = 100;
const MAX_SESSION_TABS = 40;
const MAX_CLOSED_TAB_ENTRIES = 200;

function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch (error) {
    // A parse error quotes the file, which can hold visited pages.
    diag.error("browser", "stored file unreadable, using defaults", { file: basename(filePath), error: error instanceof SyntaxError ? "invalid JSON" : error });
    return fallback;
  }
}

/** Returns whether the text reached the disk. */
function writeText(filePath: string, text: string): boolean {
  try {
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, filePath);
    return true;
  } catch {
    try {
      writeFileSync(filePath, text, "utf8");
      return true;
    } catch (error) {
      diag.error("browser", "stored file not saved", { file: basename(filePath), error });
      return false;
    }
  }
}

function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export class BrowserStorage {
  private readonly bookmarksPath: string;
  private readonly historyPath: string;
  private historyTimer?: ReturnType<typeof setTimeout>;
  /** Session file content this process last wrote; most tab events leave it unchanged. */
  private savedSession?: string;
  private readonly downloadsPath: string;
  private readonly closedTabsPath: string;
  private readonly sessionPath: string;
  private readonly prefsPath: string;
  private readonly extensionsPath: string;

  private bookmarks: BrowserBookmark[];
  private history: BrowserHistoryEntry[];
  private downloads: BrowserDownloadItem[];
  private closedTabs: ClosedTabEntry[];
  private prefs: BrowserPrefs;
  private extensions: ExtensionRegistryFile;

  constructor(baseDir: string) {
    mkdirSync(baseDir, { recursive: true });
    this.bookmarksPath = join(baseDir, "browser-bookmarks.json");
    this.historyPath = join(baseDir, "browser-history.json");
    this.downloadsPath = join(baseDir, "browser-downloads.json");
    this.closedTabsPath = join(baseDir, "browser-closed-tabs.json");
    this.sessionPath = join(baseDir, "browser-session.json");
    this.prefsPath = join(baseDir, "browser-prefs.json");
    this.extensionsPath = join(baseDir, "browser-extensions.json");

    const rawBookmarks = readJson<unknown>(this.bookmarksPath, []);
    this.bookmarks = Array.isArray(rawBookmarks)
      ? rawBookmarks.filter((b): b is BrowserBookmark => !!b && typeof b === "object" && typeof (b as BrowserBookmark).url === "string")
      : [];

    const rawHistory = readJson<unknown>(this.historyPath, []);
    this.history = Array.isArray(rawHistory)
      ? rawHistory.filter((h): h is BrowserHistoryEntry => !!h && typeof h === "object" && typeof (h as BrowserHistoryEntry).url === "string")
      : [];

    const rawDownloads = readJson<unknown>(this.downloadsPath, []);
    this.downloads = Array.isArray(rawDownloads)
      ? rawDownloads
          .filter((d): d is BrowserDownloadItem => !!d && typeof d === "object" && typeof (d as BrowserDownloadItem).id === "string")
          // Any download that was still progressing when the app exited is now interrupted.
          .map((d) => (d.state === "progressing" ? { ...d, state: "interrupted", paused: false } : d))
      : [];

    const rawClosed = readJson<unknown>(this.closedTabsPath, []);
    this.closedTabs = Array.isArray(rawClosed)
      ? rawClosed
          .filter((c): c is ClosedTabEntry => !!c && typeof c === "object"
            && typeof (c as ClosedTabEntry).id === "string"
            && typeof (c as ClosedTabEntry).url === "string"
            && isTrackableUrl((c as ClosedTabEntry).url))
          .slice(0, MAX_CLOSED_TAB_ENTRIES)
      : [];

    const rawPrefs = readJson<Partial<BrowserPrefs>>(this.prefsPath, {});
    this.prefs = { ...DEFAULT_BROWSER_PREFS, ...(rawPrefs && typeof rawPrefs === "object" ? rawPrefs : {}) };

    const rawExt = readJson<Partial<ExtensionRegistryFile>>(this.extensionsPath, {});
    this.extensions = {
      bundledEnabled: rawExt?.bundledEnabled && typeof rawExt.bundledEnabled === "object" ? { ...rawExt.bundledEnabled } : {},
      custom: Array.isArray(rawExt?.custom)
        ? rawExt.custom.filter((c): c is { path: string; enabled: boolean } => !!c && typeof c.path === "string")
        : [],
    };
  }

  /* ------------------------------ bookmarks ------------------------------- */

  listBookmarks(): BrowserBookmark[] {
    return [...this.bookmarks];
  }

  toggleBookmark(input: { url: string; title?: string; favIconUrl?: string }): { bookmarked: boolean; bookmarks: BrowserBookmark[] } {
    const url = input.url.trim();
    if (!url) return { bookmarked: false, bookmarks: this.listBookmarks() };
    const idx = this.bookmarks.findIndex((b) => b.url === url);
    if (idx >= 0) {
      this.bookmarks.splice(idx, 1);
      writeJson(this.bookmarksPath, this.bookmarks);
      return { bookmarked: false, bookmarks: this.listBookmarks() };
    }
    const entry: BrowserBookmark = {
      id: `bm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      url,
      title: input.title?.trim() || url,
      ...(input.favIconUrl && { favIconUrl: input.favIconUrl }),
      createdAt: new Date().toISOString(),
    };
    this.bookmarks = [entry, ...this.bookmarks];
    writeJson(this.bookmarksPath, this.bookmarks);
    return { bookmarked: true, bookmarks: this.listBookmarks() };
  }

  updateBookmark(id: string, patch: { title?: string; url?: string }): BrowserBookmark[] {
    this.bookmarks = this.bookmarks.map((b) => (b.id === id
      ? { ...b, ...(patch.title !== undefined && { title: patch.title.trim() || b.title }), ...(patch.url !== undefined && { url: patch.url.trim() || b.url }) }
      : b));
    writeJson(this.bookmarksPath, this.bookmarks);
    return this.listBookmarks();
  }

  removeBookmark(idOrUrl: string): BrowserBookmark[] {
    this.bookmarks = this.bookmarks.filter((b) => b.id !== idOrUrl && b.url !== idOrUrl);
    writeJson(this.bookmarksPath, this.bookmarks);
    return this.listBookmarks();
  }

  /* ------------------------------- history -------------------------------- */

  recordVisit(input: { url: string; title?: string; favIconUrl?: string }): void {
    const url = input.url.trim();
    if (!isTrackableUrl(url)) return;
    const now = new Date().toISOString();
    const existingIdx = this.history.findIndex((h) => h.url === url);
    if (existingIdx >= 0) {
      const prev = this.history[existingIdx]!;
      const updated: BrowserHistoryEntry = {
        url,
        title: input.title?.trim() || prev.title || url,
        favIconUrl: input.favIconUrl || prev.favIconUrl,
        visitedAt: now,
        visitCount: prev.visitCount + 1,
      };
      this.history.splice(existingIdx, 1);
      this.history.unshift(updated);
    } else {
      this.history.unshift({
        url,
        title: input.title?.trim() || url,
        ...(input.favIconUrl && { favIconUrl: input.favIconUrl }),
        visitedAt: now,
        visitCount: 1,
      });
      if (this.history.length > MAX_HISTORY) this.history.length = MAX_HISTORY;
    }
    this.scheduleHistoryWrite();
  }

  updateVisitMeta(url: string, meta: { title?: string; favIconUrl?: string }): void {
    if (!isTrackableUrl(url)) return;
    const entry = this.history.find((h) => h.url === url);
    if (!entry) return;
    let changed = false;
    if (meta.title?.trim() && entry.title !== meta.title.trim()) {
      entry.title = meta.title.trim();
      changed = true;
    }
    if (meta.favIconUrl && entry.favIconUrl !== meta.favIconUrl) {
      entry.favIconUrl = meta.favIconUrl;
      changed = true;
    }
    if (changed) this.scheduleHistoryWrite();
  }

  listHistory(query?: string, limit = 200): BrowserHistoryEntry[] {
    const q = query?.trim().toLowerCase();
    const filtered = q
      ? this.history.filter((h) => h.url.toLowerCase().includes(q) || h.title.toLowerCase().includes(q))
      : this.history;
    return filtered.slice(0, Math.max(1, limit));
  }

  deleteHistory(url: string): BrowserHistoryEntry[] {
    this.history = this.history.filter((h) => h.url !== url);
    this.writeHistory();
    return this.listHistory();
  }

  clearHistory(): BrowserHistoryEntry[] {
    this.history = [];
    this.writeHistory();
    return [];
  }

  private scheduleHistoryWrite(): void {
    this.historyTimer ??= setTimeout(() => this.writeHistory(), HISTORY_WRITE_DELAY_MS);
  }

  private writeHistory(): void {
    clearTimeout(this.historyTimer);
    this.historyTimer = undefined;
    writeText(this.historyPath, `${JSON.stringify(this.history)}\n`);
  }

  /** Write any pending history now (window teardown and quit). */
  flush(): void {
    if (this.historyTimer) this.writeHistory();
  }

  /* ------------------------------ downloads ------------------------------- */

  listDownloads(): BrowserDownloadItem[] {
    return [...this.downloads];
  }

  upsertDownload(item: BrowserDownloadItem): BrowserDownloadItem[] {
    const idx = this.downloads.findIndex((d) => d.id === item.id);
    if (idx >= 0) this.downloads[idx] = item;
    else this.downloads.unshift(item);
    if (this.downloads.length > MAX_DOWNLOADS) this.downloads.length = MAX_DOWNLOADS;
    writeJson(this.downloadsPath, this.downloads);
    return this.listDownloads();
  }

  clearFinishedDownloads(): BrowserDownloadItem[] {
    this.downloads = this.downloads.filter((d) => d.state === "progressing");
    writeJson(this.downloadsPath, this.downloads);
    return this.listDownloads();
  }

  /* ----------------------------- closed tabs ------------------------------ */

  listClosedTabs(query?: string, limit = MAX_CLOSED_TAB_ENTRIES): ClosedTabEntry[] {
    const q = query?.trim().toLowerCase();
    const filtered = q
      ? this.closedTabs.filter((c) => c.url.toLowerCase().includes(q) || c.title.toLowerCase().includes(q))
      : this.closedTabs;
    return filtered.slice(0, Math.max(1, limit)).map((c) => ({ ...c }));
  }

  recordClosedTab(input: { url: string; title?: string; favIconUrl?: string; reason: "wrangled" | "manual"; pinned?: boolean; closedAt?: string }): ClosedTabEntry[] {
    const url = input.url.trim();
    if (!isTrackableUrl(url)) return this.listClosedTabs();
    const entry: ClosedTabEntry = {
      id: `ct_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      url,
      title: input.title?.trim() || url,
      ...(input.favIconUrl && { favIconUrl: input.favIconUrl }),
      closedAt: input.closedAt ?? new Date().toISOString(),
      reason: input.reason,
      ...(input.pinned ? { pinned: true } : {}),
    };
    // Deduplicate identical URL so History stays concise, always keeping the newest close timestamp & reason.
    this.closedTabs = [entry, ...this.closedTabs.filter((c) => c.url !== url)].slice(0, MAX_CLOSED_TAB_ENTRIES);
    writeJson(this.closedTabsPath, this.closedTabs);
    return this.listClosedTabs();
  }

  removeClosedTab(id: string): ClosedTabEntry[] {
    const before = this.closedTabs.length;
    this.closedTabs = this.closedTabs.filter((c) => c.id !== id);
    if (this.closedTabs.length !== before) writeJson(this.closedTabsPath, this.closedTabs);
    return this.listClosedTabs();
  }

  clearClosedTabs(): ClosedTabEntry[] {
    if (this.closedTabs.length > 0) {
      this.closedTabs = [];
      writeJson(this.closedTabsPath, this.closedTabs);
    }
    return [];
  }

  /* ---------------------------- session restore --------------------------- */

  readSession(): SavedSessionTab[] {
    const raw = readJson<unknown>(this.sessionPath, []);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((t): t is SavedSessionTab => !!t && typeof t === "object" && typeof (t as SavedSessionTab).url === "string" && isTrackableUrl((t as SavedSessionTab).url))
      .slice(0, MAX_SESSION_TABS)
      .map((t) => ({
        url: t.url,
        ...(typeof t.title === "string" && t.title ? { title: t.title } : {}),
        ...(typeof t.favIconUrl === "string" && t.favIconUrl ? { favIconUrl: t.favIconUrl } : {}),
        pinned: !!t.pinned,
        active: !!t.active,
      }));
  }

  saveSession(tabs: readonly SavedSessionTab[]): void {
    const clean = tabs
      .filter((t) => isTrackableUrl(t.url))
      .slice(0, MAX_SESSION_TABS);
    const text = `${JSON.stringify(clean, null, 2)}\n`;
    if (text === this.savedSession) return;
    if (writeText(this.sessionPath, text)) this.savedSession = text;
  }

  /* -------------------------------- prefs --------------------------------- */

  getPrefs(): BrowserPrefs {
    return { ...this.prefs };
  }

  setPrefs(patch: Partial<BrowserPrefs>): BrowserPrefs {
    const next = { ...this.prefs, ...patch };
    if (typeof next.freezeAfterMinutes !== "number" || !Number.isFinite(next.freezeAfterMinutes) || next.freezeAfterMinutes < 0) {
      next.freezeAfterMinutes = DEFAULT_BROWSER_PREFS.freezeAfterMinutes;
    }
    if (typeof next.sleepAfterMinutes !== "number" || !Number.isFinite(next.sleepAfterMinutes) || next.sleepAfterMinutes < 1) {
      next.sleepAfterMinutes = DEFAULT_BROWSER_PREFS.sleepAfterMinutes;
    }
    if (typeof next.autoTidyAfterMinutes !== "number" || !Number.isFinite(next.autoTidyAfterMinutes) || next.autoTidyAfterMinutes < 1) {
      next.autoTidyAfterMinutes = DEFAULT_BROWSER_PREFS.autoTidyAfterMinutes;
    }
    if (typeof next.autoTidyMinTabs !== "number" || !Number.isFinite(next.autoTidyMinTabs) || next.autoTidyMinTabs < 0) {
      next.autoTidyMinTabs = DEFAULT_BROWSER_PREFS.autoTidyMinTabs;
    } else {
      next.autoTidyMinTabs = Math.floor(next.autoTidyMinTabs);
    }
    this.prefs = next;
    writeJson(this.prefsPath, this.prefs);
    return this.getPrefs();
  }

  /* ------------------------------ extensions ------------------------------ */

  getExtensionRegistry(): ExtensionRegistryFile {
    return {
      bundledEnabled: { ...this.extensions.bundledEnabled },
      custom: this.extensions.custom.map((c) => ({ ...c })),
    };
  }

  setBundledExtensionEnabled(key: string, enabled: boolean): ExtensionRegistryFile {
    this.extensions.bundledEnabled[key] = enabled;
    writeJson(this.extensionsPath, this.extensions);
    return this.getExtensionRegistry();
  }

  upsertCustomExtension(path: string, enabled: boolean): ExtensionRegistryFile {
    const idx = this.extensions.custom.findIndex((c) => c.path === path);
    if (idx >= 0) this.extensions.custom[idx] = { path, enabled };
    else this.extensions.custom.push({ path, enabled });
    writeJson(this.extensionsPath, this.extensions);
    return this.getExtensionRegistry();
  }

  removeCustomExtension(path: string): ExtensionRegistryFile {
    this.extensions.custom = this.extensions.custom.filter((c) => c.path !== path);
    writeJson(this.extensionsPath, this.extensions);
    return this.getExtensionRegistry();
  }
}
