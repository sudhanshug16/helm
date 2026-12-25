/**
 * Partial Chrome Extension engine for Helm Desktop's embedded Chromium (`persist:helm-browser`).
 *
 * - Pre-installs uBlock Origin (`gorhill/uBlock`) out of the box from `<resources>/extensions/ublock-origin`
 *   with live blocked counter badge, native popup UI (`popup-fenix.html`), Dashboard, Logger, and context menu.
 * - Supports loading user-selected unpacked Chrome extensions (MV2/MV3) with enable/disable/options/remove.
 * - Powered by `electron-chrome-extensions` with our Electron 45+ preload patch (`chrome-extension-api.preload.cjs`).
 */
import { Menu, app as electronApp, dialog, type BrowserWindow, type MenuItem, type Session, type WebContents } from "electron";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { ElectronChromeExtensions } from "electron-chrome-extensions";
import type { BrowserExtensionInfo } from "../src/lib/browser-features";
import type { BrowserStorage } from "./browser-storage";
import { diag } from "./diagnostics";
import { findBundledExtensionDir, readManifestInfo, UBLOCK_BUNDLED_KEY } from "./extension-manifest";
import { purgePoisonedExtensionStorage } from "./extension-storage-rescue";

export interface ExtensionManagerHost {
  openExtensionTab(url: string, activate: boolean): { webContents: WebContents; window: BrowserWindow };
  selectTabByWebContents(wc: WebContents): void;
  closeTabByWebContents(wc: WebContents): void;
  openExtensionsSettings(): void;
  onChanged(extensions: BrowserExtensionInfo[]): void;
}

interface ManagedExtension {
  key: string;
  bundled: boolean;
  path: string;
  enabled: boolean;
  runtimeId?: string;
  name: string;
  version: string;
  description: string;
  iconDataUrl?: string;
  optionsPath?: string;
  popupPath?: string;
  error?: string;
}

interface BrowserActionStateSnapshot {
  activeTabId?: number;
  actions: Array<{
    id: string;
    title?: string;
    popup?: string;
    text?: string;
    color?: string;
    tabs?: Record<string, { title?: string; popup?: string; text?: string; color?: string }>;
  }>;
}

type InternalBrowserActionApi = {
  getState(): BrowserActionStateSnapshot;
  activateClick(details: {
    extensionId: string;
    tabId: number;
    anchorRect: { x: number; y: number; width: number; height: number };
    alignment?: string;
  }): void;
  onUpdate: () => void;
};

/** The slice of `electron-chrome-extensions`' internal tab store `moveTabToWindow` re-points (checked at runtime). */
interface TabStoreInternals {
  tabs?: unknown;
  windows?: unknown;
  tabToWindow?: unknown;
  addWindow?: unknown;
}

type CheckedTabStore = {
  tabs: Set<WebContents>;
  windows: Set<BrowserWindow>;
  tabToWindow: WeakMap<WebContents, BrowserWindow>;
  addWindow(win: BrowserWindow): void;
};

const isTabStore = (store: TabStoreInternals | undefined): store is CheckedTabStore =>
  !!store && store.tabs instanceof Set && store.windows instanceof Set && store.tabToWindow instanceof WeakMap
  && typeof store.addWindow === "function";

export class ExtensionManager {
  private readonly chromeExt?: ElectronChromeExtensions;
  private readonly managed = new Map<string, ManagedExtension>();
  private readonly loadedIds = new Set<string>();
  private activeWebContentsId?: number;
  private activeWebContents?: WebContents;
  /** Re-entrancy depth while Helm itself is syncing tab state into electron-chrome-extensions. */
  private hostSyncDepth = 0;
  private emitTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(
    private readonly ses: Session,
    private readonly storage: BrowserStorage,
    private readonly host: ExtensionManagerHost,
    private readonly appRoot?: string,
  ) {
    try {
      this.chromeExt = new ElectronChromeExtensions({
        session: ses,
        createTab: async (details) => {
          const url = details.url || "about:blank";
          const opened = this.host.openExtensionTab(url, details.active !== false);
          return [opened.webContents, opened.window];
        },
        selectTab: (tab) => {
          // `electron-chrome-extensions` invokes `impl.selectTab` synchronously during our own
          // `addTab()` (via TabsAPI.observeTab -> onActivated) and `selectTab()` calls.
          // Only forward genuine extension-initiated switches (e.g. `chrome.tabs.update({ active: true })`),
          // otherwise background preloads & tab switches echo `appRoute` back and ping-pong forever.
          if (this.hostSyncDepth > 0) return;
          this.host.selectTabByWebContents(tab);
        },
        removeTab: (tab) => {
          if (this.hostSyncDepth > 0) return;
          this.host.closeTabByWebContents(tab);
        },
      });

      // Ensure our Electron-45-patched `chrome-extension-api.preload.cjs` (adjacent to main.cjs) is registered.
      // Must be `.cjs` because `@helm/desktop` has `"type": "module"` in package.json.
      const patchedPreload = this.resolvePatchedPreload();
      if (patchedPreload) {
        try { ses.unregisterPreloadScript("crx-mv2-preload"); } catch { /* ignore */ }
        try { ses.unregisterPreloadScript("crx-mv3-preload"); } catch { /* ignore */ }
        try { ses.registerPreloadScript({ id: "crx-mv2-preload", type: "frame", filePath: patchedPreload }); } catch { /* ignore */ }
        try { ses.registerPreloadScript({ id: "crx-mv3-preload", type: "service-worker", filePath: patchedPreload }); } catch { /* ignore */ }
      }

      // Hook browserAction updates (e.g. uBlock Origin incrementing its blocked-request badge count).
      const ba = this.browserActionApi();
      if (ba && typeof ba.onUpdate === "function") {
        const origOnUpdate = ba.onUpdate.bind(ba);
        ba.onUpdate = () => {
          origOnUpdate();
          this.scheduleEmit();
        };
      }
    } catch (error) {
      // Browsing works without extensions, so a broken extension host must not stop the browser.
      diag.warn("app", "extension host failed to start", { error });
    }
  }

  private resolvePatchedPreload(): string | undefined {
    const candidates = [
      join(__dirname, "chrome-extension-api.preload.cjs"),
      ...(this.appRoot ? [join(this.appRoot, "dist-electron", "chrome-extension-api.preload.cjs")] : []),
    ];
    return candidates.find((p) => existsSync(p));
  }

  private browserActionApi(): InternalBrowserActionApi | undefined {
    const ext = this.chromeExt as unknown as { api?: { browserAction?: InternalBrowserActionApi } } | undefined;
    return ext?.api?.browserAction;
  }

  /** Load bundled uBlock Origin + any persisted unpacked extensions. Safe to call once after BrowserManager init. */
  async initialize(): Promise<void> {
    if (this.disposed) return;
    // 0. Rescue profiles poisoned by the old `storage.managed -> storage.local` alias (multi-GB self-nesting
    //    `cachedManagedStorage` in uBlock Origin's LevelDB). Must run BEFORE any `loadExtension()`, otherwise
    //    uBO's `storage.local.get(null)` pulls the whole bomb into RAM and hangs/OOM-crashes the main process.
    this.purgePoisonedStorage();
    const reg = this.storage.getExtensionRegistry();

    // 1. Pre-installed uBlock Origin (enabled by default unless explicitly toggled off).
    const uboDir = findBundledExtensionDir("ublock-origin", this.appRoot);
    const uboEnabled = reg.bundledEnabled[UBLOCK_BUNDLED_KEY] !== false;
    if (uboDir) {
      await this.registerDir({ key: UBLOCK_BUNDLED_KEY, bundled: true, path: uboDir, enabled: uboEnabled });
    } else {
      this.managed.set(UBLOCK_BUNDLED_KEY, {
        key: UBLOCK_BUNDLED_KEY,
        bundled: true,
        path: "",
        enabled: false,
        name: "uBlock Origin",
        version: "1.77.4",
        description: "Efficient wide-spectrum ad & tracker blocker (run `bun run prepare:extensions` in dev).",
        error: "Extension files not bundled in this dev build.",
      });
    }

    // 2. User-added unpacked Chrome extensions.
    for (const custom of reg.custom) {
      if (!existsSync(join(custom.path, "manifest.json"))) {
        this.managed.set(custom.path, {
          key: custom.path,
          bundled: false,
          path: custom.path,
          enabled: false,
          name: basename(custom.path),
          version: "0.0.0",
          description: "",
          error: "Folder or manifest.json no longer exists.",
        });
        continue;
      }
      await this.registerDir({ key: custom.path, bundled: false, path: custom.path, enabled: custom.enabled });
    }

    this.scheduleEmit();
  }

  private purgePoisonedStorage(): void {
    try {
      const storagePath = (this.ses as Session & { storagePath?: string | null }).storagePath;
      const partition = storagePath ? basename(storagePath) : undefined;
      const purged = purgePoisonedExtensionStorage(electronApp.getPath("userData"), { partition });
      for (const p of purged) {
        console.warn(`[extensions] purged poisoned extension storage (${p.reason}, ${p.bytes} bytes): ${p.dir}`);
      }
    } catch { /* best effort; never block extension startup */ }
  }

  private async registerDir(spec: { key: string; bundled: boolean; path: string; enabled: boolean }): Promise<ManagedExtension> {
    const meta = readManifestInfo(spec.path);
    const entry: ManagedExtension = {
      key: spec.key,
      bundled: spec.bundled,
      path: spec.path,
      enabled: spec.enabled,
      ...meta,
    };
    this.managed.set(spec.key, entry);
    if (spec.enabled) {
      await this.loadIntoSession(entry);
    }
    return entry;
  }

  private async loadIntoSession(entry: ManagedExtension): Promise<void> {
    if (!entry.path || !existsSync(join(entry.path, "manifest.json"))) {
      entry.error = "Extension folder missing.";
      return;
    }
    try {
      const loaded = await this.ses.extensions.loadExtension(entry.path, { allowFileAccess: false });
      entry.runtimeId = loaded.id;
      entry.name = loaded.name || entry.name;
      entry.version = loaded.version || entry.version;
      entry.error = undefined;
      this.loadedIds.add(loaded.id);
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error);
    }
  }

  private unloadFromSession(entry: ManagedExtension): void {
    if (!entry.runtimeId) return;
    try {
      this.ses.extensions.removeExtension(entry.runtimeId);
    } catch { /* already removed */ }
    this.loadedIds.delete(entry.runtimeId);
    entry.runtimeId = undefined;
  }

  /* ----------------------------- tab hooks -------------------------------- */

  addTab(wc: WebContents, win: BrowserWindow): void {
    const prevActive = this.activeWebContents;
    this.hostSyncDepth++;
    try {
      this.chromeExt?.addTab(wc, win);
      // `TabsAPI.observeTab` unconditionally activates every newly added tab inside `chromeExt`,
      // even for background-preloaded Web Apps. Restore the real active tab if one is already shown.
      if (prevActive && prevActive !== wc && !prevActive.isDestroyed()) {
        this.chromeExt?.selectTab(prevActive);
      }
    } catch { /* ignore */ } finally {
      this.hostSyncDepth--;
    }
  }

  removeTab(wc: WebContents): void {
    if (this.activeWebContents === wc) {
      this.activeWebContents = undefined;
      this.activeWebContentsId = undefined;
    }
    this.hostSyncDepth++;
    try { this.chromeExt?.removeTab(wc); } catch { /* ignore */ } finally {
      this.hostSyncDepth--;
    }
  }

  /**
   * A tab's view moved to another window (popped out / docked back): re-associate it so extension popups,
   * `chrome.windows` and `chrome.tabs` anchor to the window it lives in now. Runs under `hostSyncDepth`,
   * so the move never echoes `selectTab` / `removeTab` back to Helm as a user action.
   */
  moveTabToWindow(wc: WebContents, win: BrowserWindow): void {
    if (!this.chromeExt || wc.isDestroyed() || win.isDestroyed()) return;
    this.hostSyncDepth++;
    try {
      const store = (this.chromeExt as unknown as { ctx?: { store?: TabStoreInternals } }).ctx?.store;
      if (isTabStore(store)) {
        // Re-point the tab in place: re-adding it would re-run the library's per-tab observers (duplicate listeners).
        if (!store.tabs.has(wc)) {
          this.chromeExt.addTab(wc, win);
        } else {
          const previous = store.tabToWindow.get(wc);
          store.tabToWindow.set(wc, win);
          store.addWindow(win);
          // Like the library's own `removeTab`: a window left without tabs is no longer tracked. Otherwise its
          // `closed` handler would call `destroy()` on the already-closed window.
          if (previous && previous !== win && ![...store.tabs].some((tab) => store.tabToWindow.get(tab) === previous)) {
            store.windows.delete(previous);
          }
        }
      } else {
        this.chromeExt.removeTab(wc);
        this.chromeExt.addTab(wc, win);
      }
      // Adding a tab activates it inside the library: restore the real active tab.
      const active = this.activeWebContents;
      if (active && active !== wc && !active.isDestroyed()) this.chromeExt.selectTab(active);
    } catch { /* ignore */ } finally {
      this.hostSyncDepth--;
    }
  }

  selectTab(wc: WebContents): void {
    this.activeWebContents = wc;
    this.activeWebContentsId = wc.id;
    this.hostSyncDepth++;
    try { this.chromeExt?.selectTab(wc); } catch { /* ignore */ } finally {
      this.hostSyncDepth--;
    }
    this.scheduleEmit();
  }

  getContextMenuItems(wc: WebContents, params: Electron.ContextMenuParams): MenuItem[] {
    try {
      return this.chromeExt?.getContextMenuItems(wc, params) ?? [];
    } catch {
      return [];
    }
  }

  /** True when `url` points inside one of our currently loaded Chrome extensions (e.g. uBlock Dashboard / Logger). */
  isLoadedExtensionUrl(url: string): boolean {
    const match = /^chrome-extension:\/\/([a-z0-9]{16,64})\//i.exec(url);
    return !!match && this.loadedIds.has(match[1]!);
  }

  /* ----------------------------- public API ------------------------------- */

  list(tabWebContentsId?: number): BrowserExtensionInfo[] {
    const targetTabId = tabWebContentsId ?? this.activeWebContentsId;
    const state = this.browserActionApi()?.getState();
    const actionById = new Map((state?.actions ?? []).map((a) => [a.id, a]));

    const result: BrowserExtensionInfo[] = [];
    for (const entry of this.managed.values()) {
      const action = entry.runtimeId ? actionById.get(entry.runtimeId) : undefined;
      const tabAction = targetTabId !== undefined && action?.tabs ? action.tabs[String(targetTabId)] : undefined;
      const baseUrl = entry.runtimeId ? `chrome-extension://${entry.runtimeId}/` : undefined;
      const optionsRel = entry.optionsPath ?? (entry.key === UBLOCK_BUNDLED_KEY ? "dashboard.html" : undefined);
      const popupRel = tabAction?.popup ?? action?.popup ?? entry.popupPath;
      result.push({
        id: entry.runtimeId ?? entry.key,
        key: entry.key,
        name: entry.name,
        version: entry.version,
        description: entry.description,
        bundled: entry.bundled,
        enabled: entry.enabled,
        loaded: !!entry.runtimeId,
        path: entry.path,
        iconDataUrl: entry.iconDataUrl,
        ...(baseUrl && optionsRel && { optionsUrl: `${baseUrl}${optionsRel.replace(/^\/+/, "")}` }),
        ...(baseUrl && popupRel && { popupUrl: `${baseUrl}${popupRel.replace(/^\/+/, "")}` }),
        badgeText: tabAction?.text ?? action?.text ?? "",
        badgeColor: tabAction?.color ?? action?.color,
        title: tabAction?.title ?? action?.title ?? entry.name,
        ...(entry.error && { error: entry.error }),
      });
    }
    return result;
  }

  private findEntry(keyOrId: string): ManagedExtension | undefined {
    return this.managed.get(keyOrId)
      ?? [...this.managed.values()].find((e) => e.runtimeId === keyOrId);
  }

  async setEnabled(keyOrId: string, enabled: boolean): Promise<BrowserExtensionInfo[]> {
    const entry = this.findEntry(keyOrId);
    if (!entry) return this.list();
    entry.enabled = enabled;
    if (entry.bundled) this.storage.setBundledExtensionEnabled(entry.key, enabled);
    else this.storage.upsertCustomExtension(entry.path, enabled);

    if (enabled && !entry.runtimeId) await this.loadIntoSession(entry);
    else if (!enabled && entry.runtimeId) this.unloadFromSession(entry);

    this.scheduleEmit();
    return this.list();
  }

  async loadUnpacked(parentWin: BrowserWindow): Promise<{ added?: BrowserExtensionInfo; extensions: BrowserExtensionInfo[] }> {
    const picked = await dialog.showOpenDialog(parentWin, {
      title: "Select unpacked Chrome extension folder",
      properties: ["openDirectory"],
    });
    if (picked.canceled || !picked.filePaths[0]) {
      return { extensions: this.list() };
    }
    const dir = picked.filePaths[0];
    if (!existsSync(join(dir, "manifest.json"))) {
      throw new Error("The selected folder does not contain a manifest.json file.");
    }
    this.storage.upsertCustomExtension(dir, true);
    const entry = await this.registerDir({ key: dir, bundled: false, path: dir, enabled: true });
    if (entry.error) {
      throw new Error(`Could not load extension: ${entry.error}`);
    }
    const extensions = this.list();
    this.scheduleEmit();
    return { added: extensions.find((e) => e.key === dir), extensions };
  }

  remove(keyOrId: string): BrowserExtensionInfo[] {
    const entry = this.findEntry(keyOrId);
    if (!entry || entry.bundled) return this.list();
    this.unloadFromSession(entry);
    this.managed.delete(entry.key);
    this.storage.removeCustomExtension(entry.path);
    this.scheduleEmit();
    return this.list();
  }

  openPopup(keyOrId: string, tabWebContentsId: number, anchorRect: { x: number; y: number; width: number; height: number }): void {
    const entry = this.findEntry(keyOrId);
    const ba = this.browserActionApi();
    if (!entry?.runtimeId || !ba) return;
    try {
      ba.activateClick({
        extensionId: entry.runtimeId,
        tabId: tabWebContentsId,
        anchorRect,
      });
    } catch {
      // Fallback: if popup couldn't anchor (e.g. no active tab), open the extension's dashboard/options page.
      this.openOptions(keyOrId);
    }
  }

  openOptions(keyOrId: string, page?: string): void {
    const entry = this.findEntry(keyOrId);
    if (!entry?.runtimeId) return;
    const rel = page ?? entry.optionsPath ?? (entry.key === UBLOCK_BUNDLED_KEY ? "dashboard.html" : undefined);
    if (!rel) return;
    const url = `chrome-extension://${entry.runtimeId}/${rel.replace(/^\/+/, "")}`;
    this.host.openExtensionTab(url, true);
  }

  openContextMenu(keyOrId: string, win: BrowserWindow, anchorRect: { x: number; y: number; width: number; height: number }): void {
    const entry = this.findEntry(keyOrId);
    if (!entry) return;
    const items: Electron.MenuItemConstructorOptions[] = [
      { label: `${entry.name} ${entry.version}`, enabled: false },
      { type: "separator" },
    ];
    if (entry.runtimeId && (entry.optionsPath || entry.key === UBLOCK_BUNDLED_KEY)) {
      items.push({
        label: entry.key === UBLOCK_BUNDLED_KEY ? "Open uBlock Origin Dashboard" : "Extension Options",
        click: () => this.openOptions(entry.key),
      });
    }
    if (entry.runtimeId && entry.key === UBLOCK_BUNDLED_KEY) {
      items.push({
        label: "Open Request Logger",
        click: () => this.openOptions(entry.key, "logger-ui.html"),
      });
    }
    items.push(
      {
        label: entry.enabled ? "Disable extension" : "Enable extension",
        click: () => { void this.setEnabled(entry.key, !entry.enabled); },
      },
      { type: "separator" },
      {
        label: "Manage Extensions…",
        click: () => this.host.openExtensionsSettings(),
      },
    );
    Menu.buildFromTemplate(items).popup({
      window: win,
      x: Math.floor(anchorRect.x),
      y: Math.floor(anchorRect.y + anchorRect.height),
    });
  }

  private scheduleEmit(): void {
    if (this.disposed || this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = undefined;
      if (this.disposed) return;
      this.host.onChanged(this.list());
    }, 60);
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.emitTimer);
  }
}
