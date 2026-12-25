import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import type { PodBrowserTab } from "@helm/protocol";
import { BrowserStorage } from "../../electron/browser-storage";
import { readManifestInfo, UBLOCK_BUNDLED_KEY } from "../../electron/extension-manifest";
import { fileContainsBytes, purgePoisonedExtensionStorage } from "../../electron/extension-storage-rescue";
import { patchExtensionPreloadSource } from "../../scripts/prepare-extension-preload";
import { handleBrowserShortcut } from "../components/AppShell";
import { PrimaryNav } from "../components/SidebarNav";
import {
  buildSearchUrl,
  DEFAULT_BROWSER_PREFS,
  formatBytes,
  formatZoomPercent,
  normalizeAddressWithPrefs,
  rankOmniboxSuggestions,
  type BrowserExtensionInfo,
} from "../lib/browser-features";
import type { DesktopBrowserApi } from "../lib/desktop-bridge";
import { useHelmStore } from "../store/useHelmStore";
import { BrowserSettings } from "../views/BrowserSettings";
import { BrowserView } from "../views/BrowserView";
import { SettingsLayout } from "../views/SettingsView";

const baseTab: PodBrowserTab = {
  tabId: 7,
  url: "https://example.com/docs",
  title: "Example Docs",
  pinned: false,
  active: true,
  loading: false,
  canGoBack: true,
  canGoForward: false,
  paused: false,
  agentActive: false,
};

const fakeUboExt: BrowserExtensionInfo = {
  id: "paobpdmabknhkamipnmmdkcjhieodhil",
  key: UBLOCK_BUNDLED_KEY,
  name: "uBlock Origin",
  version: "1.77.4",
  description: "Finally, an efficient wide-spectrum content blocker.",
  bundled: true,
  enabled: true,
  loaded: true,
  path: "/app/resources/extensions/ublock-origin",
  iconDataUrl: "data:image/png;base64,iVBORw0KGgo=",
  optionsUrl: "chrome-extension://paobpdmabknhkamipnmmdkcjhieodhil/dashboard.html",
  popupUrl: "chrome-extension://paobpdmabknhkamipnmmdkcjhieodhil/popup-fenix.html",
  badgeText: "12",
  badgeColor: "#cc2222",
  title: "uBlock Origin (12)",
};

const stubNative = {
  loadUnpackedExtension: async () => ({ extensions: [] }),
  setExtensionEnabled: async () => [],
  openExtensionOptions: async () => {},
} as unknown as DesktopBrowserApi;

const initialStoreSnapshot = { ...useHelmStore.getInitialState() };
function renderState(patch: Partial<ReturnType<typeof useHelmStore.getState>>) {
  useHelmStore.setState(patch);
  Object.assign(useHelmStore.getInitialState(), patch);
}

const STORAGE_FACTORY_SAMPLE = `
        storage: {
          factory: (base) => {
            const local = base && base.local;
            return {
              ...base,
              // TODO: provide a backend for browsers to opt-in to
              managed: local,
              sync: local
            };
          }
        },`;

afterEach(() => {
  useHelmStore.setState(initialStoreSnapshot);
  Object.assign(useHelmStore.getInitialState(), initialStoreSnapshot);
});

describe("Basic browser features, storage & uBlock Origin extension support", () => {
  test("buildSearchUrl & normalizeAddressWithPrefs honor configured search engines and direct URLs", () => {
    expect(buildSearchUrl("helm browser", { searchEngine: "duckduckgo" })).toBe("https://duckduckgo.com/?q=helm%20browser");
    expect(buildSearchUrl("react 19", { searchEngine: "kagi" })).toBe("https://kagi.com/search?q=react%2019");
    expect(buildSearchUrl("uBlock", { searchEngine: "custom", customSearchUrl: "https://search.internal/?query=%s" }))
      .toBe("https://search.internal/?query=uBlock");
    expect(normalizeAddressWithPrefs("localhost:3000/app", DEFAULT_BROWSER_PREFS)).toBe("https://localhost:3000/app");
    expect(normalizeAddressWithPrefs("github.com/gorhill/uBlock", DEFAULT_BROWSER_PREFS)).toBe("https://github.com/gorhill/uBlock");
    expect(normalizeAddressWithPrefs("how to block ads", { searchEngine: "brave" })).toBe("https://search.brave.com/search?q=how%20to%20block%20ads");
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatZoomPercent(1.2)).toBe("120%");
  });

  test("rankOmniboxSuggestions ranks open tabs, bookmarks, and history cleanly", () => {
    const items = rankOmniboxSuggestions("example", {
      tabs: [baseTab],
      bookmarks: [{ id: "bm1", url: "https://example.org", title: "Example Org", createdAt: "2026-12-10T00:00:00Z" }],
      history: [{ url: "https://news.example.net", title: "Example News", visitedAt: "2026-12-10T00:00:00Z", visitCount: 5 }],
      prefs: DEFAULT_BROWSER_PREFS,
    });
    expect(items[0]?.kind).toBe("search");
    expect(items.some((i) => i.kind === "tab" && i.tabId === 7)).toBe(true);
    expect(items.some((i) => i.kind === "bookmark" && i.url === "https://example.org")).toBe(true);
    expect(items.some((i) => i.kind === "history" && i.url === "https://news.example.net")).toBe(true);
  });

  test("history bursts are written once, clearing is immediate, and an unchanged session is not rewritten", async () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-browser-store-"));
    const history = join(dir, "browser-history.json");
    const session = join(dir, "browser-session.json");
    try {
      const store = new BrowserStorage(dir);
      store.recordVisit({ url: "https://example.com", title: "One" });
      for (let i = 0; i < 50; i++) store.updateVisitMeta("https://example.com", { title: `Title ${i}` });
      expect(existsSync(history)).toBe(false);
      await Bun.sleep(2_200);
      expect(JSON.parse(readFileSync(history, "utf8"))).toMatchObject([{ url: "https://example.com", title: "Title 49" }]);

      // Clearing must not wait, and must cancel the pending write that still holds the old entries.
      store.recordVisit({ url: "https://private.example", title: "Private" });
      store.clearHistory();
      expect(JSON.parse(readFileSync(history, "utf8"))).toEqual([]);
      store.recordVisit({ url: "https://private.example", title: "Private" });
      store.deleteHistory("https://private.example");
      store.flush();
      expect(readFileSync(history, "utf8")).not.toContain("private");

      const tabs = [{ url: "https://example.com", pinned: false, active: true }];
      store.saveSession(tabs);
      writeFileSync(session, "[]"); // a rewrite would replace this marker
      store.saveSession(tabs);
      expect(readFileSync(session, "utf8")).toBe("[]");
      store.saveSession([{ ...tabs[0]!, pinned: true }]);
      expect(store.readSession()).toMatchObject([{ url: "https://example.com", pinned: true }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("BrowserStorage persists bookmarks, history, downloads, session tabs, prefs, and extensions across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-browser-store-"));
    try {
      const store1 = new BrowserStorage(dir);

      // Bookmarks
      const added = store1.toggleBookmark({ url: "https://github.com/gorhill/uBlock", title: "uBlock Origin" });
      expect(added.bookmarked).toBe(true);
      expect(added.bookmarks).toHaveLength(1);
      store1.updateBookmark(added.bookmarks[0]!.id, { title: "uBO Repo" });

      // History (dedupes URLs, ignores about:blank & chrome-extension://)
      store1.recordVisit({ url: "about:blank", title: "Blank" });
      store1.recordVisit({ url: "chrome-extension://abc/dashboard.html", title: "Dashboard" });
      store1.recordVisit({ url: "https://example.com", title: "Example" });
      store1.recordVisit({ url: "https://example.com", title: "Example" });
      store1.updateVisitMeta("https://example.com", { title: "Example Updated", favIconUrl: "https://example.com/favicon.ico" });

      // Downloads (in-progress download becomes interrupted after restart)
      store1.upsertDownload({
        id: "dl_1",
        filename: "archive.zip",
        url: "https://example.com/archive.zip",
        savePath: "/tmp/archive.zip",
        receivedBytes: 512,
        totalBytes: 1024,
        state: "progressing",
        paused: false,
        startedAt: "2026-12-10T00:00:00Z",
      });

      // Session tabs, prefs, extension registry
      store1.saveSession([
        { url: "https://example.com", pinned: true, active: true },
        { url: "about:blank", pinned: false, active: false },
      ]);
      store1.setPrefs({ searchEngine: "kagi", showBookmarksBar: false });
      store1.setBundledExtensionEnabled(UBLOCK_BUNDLED_KEY, false);
      store1.upsertCustomExtension("/tmp/my-ext", true);

      // History is written in the background; quitting flushes it.
      expect(existsSync(join(dir, "browser-history.json"))).toBe(false);
      store1.flush();

      // Reload fresh instance from disk
      const store2 = new BrowserStorage(dir);
      expect(store2.listBookmarks()[0]?.title).toBe("uBO Repo");
      expect(store2.listHistory()).toHaveLength(1);
      expect(store2.listHistory()[0]).toMatchObject({ url: "https://example.com", title: "Example Updated", visitCount: 2 });
      expect(store2.listDownloads()[0]?.state).toBe("interrupted");
      expect(store2.readSession()).toEqual([{ url: "https://example.com", pinned: true, active: true }]);
      expect(store2.getPrefs()).toMatchObject({ searchEngine: "kagi", showBookmarksBar: false, restoreSession: true });
      expect(store2.getExtensionRegistry()).toEqual({
        bundledEnabled: { [UBLOCK_BUNDLED_KEY]: false },
        custom: [{ path: "/tmp/my-ext", enabled: true }],
      });

      // Cleanup mutations
      expect(store2.toggleBookmark({ url: "https://github.com/gorhill/uBlock" }).bookmarked).toBe(false);
      expect(store2.clearHistory()).toEqual([]);
      expect(store2.clearFinishedDownloads()).toEqual([]);
      expect(store2.removeCustomExtension("/tmp/my-ext").custom).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("extension preload patcher preserves chrome.* APIs on Electron 45+ MV2 pages and bundled uBlock Origin manifest parses cleanly", () => {
    const sample = `
      if (true) {
        console.log(fnName, args);
      }
    if (!process.contextIsolated) {
      console.warn(\`injectExtensionAPIs: context isolation disabled in \${location.href}\`);
      mainWorldScript();
      return;
    }`;
    const patched = patchExtensionPreloadSource(sample + STORAGE_FACTORY_SAMPLE);
    expect(patched).toContain('Object.defineProperty(globalThis, "chrome"');
    expect(patched).not.toContain("console.log(fnName, args)");

    const bundledDir = join(import.meta.dir, "..", "..", "resources", "extensions", "ublock-origin");
    if (existsSync(join(bundledDir, "manifest.json"))) {
      const info = readManifestInfo(bundledDir);
      expect(info.name).toBe("uBlock Origin");
      expect(info.version).toBe("1.77.4");
      expect(info.popupPath).toBe("popup-fenix.html");
      expect(info.iconDataUrl).toMatch(/^data:image\/png;base64,/);
    }

    const builderYml = readFileSync(join(import.meta.dir, "..", "..", "electron-builder.yml"), "utf8");
    expect(builderYml).toContain("from: resources/extensions");
    expect(builderYml).toContain("to: extensions");

    // Preload MUST be emitted as .cjs because @helm/desktop sets "type": "module".
    const preloadScript = readFileSync(join(import.meta.dir, "..", "..", "scripts", "prepare-extension-preload.ts"), "utf8");
    expect(preloadScript).toContain("chrome-extension-api.preload.cjs");
  });

  test("extension preload patcher drops the storage.managed/sync -> local alias (uBO cachedManagedStorage OOM bomb)", () => {
    const req = createRequire(join(import.meta.dir, "..", "..", "package.json"));
    const upstream = readFileSync(req.resolve("electron-chrome-extensions/preload"), "utf8");
    expect(upstream).toContain("managed: local");

    const patched = patchExtensionPreloadSource(upstream);
    expect(patched).not.toContain("managed: local");
    expect(patched).not.toContain("sync: local");
    expect(patched).toContain("return { ...base };");
    expect(patched).toContain('local.remove?.("cachedManagedStorage")');
    expect(patched).toContain("__helmCachedManagedStorageEvicted");
    expect(patched).toContain('Object.defineProperty(globalThis, "chrome"');

    // Patched storage factory: no managed/sync, one-time eviction of the leftover key.
    const factorySrc = /storage: \{\s*factory: (\(base\) => \{[\s\S]*?return \{ \.\.\.base \};\s*\})/.exec(patched)?.[1];
    expect(factorySrc).toBeDefined();
    const removed: string[] = [];
    const local = { get: () => {}, remove: (key: string) => { removed.push(key); return Promise.resolve(); } };
    const g = globalThis as { __helmCachedManagedStorageEvicted?: boolean };
    delete g.__helmCachedManagedStorageEvicted;
    try {
      const factory = new Function(`return ${factorySrc}`)() as (base: unknown) => Record<string, unknown>;
      const api = factory({ local, onChanged: {} });
      factory({ local });
      expect(api.local).toBe(local);
      expect(api.managed).toBeUndefined();
      expect(api.sync).toBeUndefined();
      expect(removed).toEqual(["cachedManagedStorage"]);
    } finally {
      delete g.__helmCachedManagedStorageEvicted;
    }

    const contextGuardOnly = `    if (!process.contextIsolated) {
      console.warn(\`injectExtensionAPIs: context isolation disabled in \${location.href}\`);
      mainWorldScript();
      return;
    }`;
    expect(() => patchExtensionPreloadSource(contextGuardOnly)).toThrow(/storage factory/);
  });

  test("purgePoisonedExtensionStorage removes cachedManagedStorage / oversized LevelDB dirs and keeps clean ones", () => {
    const userData = mkdtempSync(join(tmpdir(), "helm-ext-rescue-"));
    try {
      const partRoot = join(userData, "Partitions", "helm-browser", "Local Extension Settings");
      const rootLevel = join(userData, "Local Extension Settings");
      const mk = (root: string, id: string, files: Record<string, string | Buffer>) => {
        const dir = join(root, id);
        mkdirSync(dir, { recursive: true });
        for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
        return dir;
      };
      const poisonedLog = mk(partRoot, "ubo-log", { "000003.log": `\x00\x01{"cachedManagedStorage":{"x":1}}`, CURRENT: "MANIFEST-000001\n" });
      // Marker straddling the 256 KB scan-chunk boundary must still be found.
      const ldbBody = Buffer.concat([Buffer.alloc(256 * 1024 - 7, 0x61), Buffer.from("cachedManagedStorage"), Buffer.alloc(100, 0x62)]);
      const poisonedLdb = mk(rootLevel, "ubo-ldb", { "000005.ldb": ldbBody });
      const oversized = mk(partRoot, "big-ext", { "000007.ldb": Buffer.alloc(4096, 0x63) });
      const clean = mk(partRoot, "clean-ext", { "000009.log": "user-filters ||ads.example^", LOCK: "" });
      // Marker in a non-LevelDB file is ignored.
      const cleanOther = mk(partRoot, "clean-other", { "notes.txt": "cachedManagedStorage" });

      expect(fileContainsBytes(join(poisonedLdb, "000005.ldb"), Buffer.from("cachedManagedStorage"), 64 * 1024)).toBe(true);

      const purged = purgePoisonedExtensionStorage(userData, { maxBytes: 2048 });
      expect(purged.map((p) => [p.dir, p.reason]).sort()).toEqual([
        [oversized, "size"],
        [poisonedLog, "marker"],
        [poisonedLdb, "size"],
      ].sort());
      expect(existsSync(poisonedLog)).toBe(false);
      expect(existsSync(poisonedLdb)).toBe(false);
      expect(existsSync(oversized)).toBe(false);
      expect(existsSync(join(clean, "000009.log"))).toBe(true);
      expect(existsSync(join(cleanOther, "notes.txt"))).toBe(true);

      // With the default 128 MB cap the chunk-straddling .ldb is caught by the marker scan.
      const poisonedLdb2 = mk(rootLevel, "ubo-ldb2", { "000005.ldb": ldbBody });
      expect(purgePoisonedExtensionStorage(userData)).toEqual([{ dir: poisonedLdb2, reason: "marker", bytes: ldbBody.length }]);
      expect(existsSync(poisonedLdb2)).toBe(false);
      expect(existsSync(clean)).toBe(true);

      // Missing roots are a no-op.
      expect(purgePoisonedExtensionStorage(join(userData, "does-not-exist"))).toEqual([]);
    } finally {
      rmSync(userData, { recursive: true, force: true });
    }
  });

  test("BrowserView renders uBlock Origin toolbar controls, Bookmarks bar, Find bar, Zoom pill, Audio indicator, Side panel & Target URL", () => {
    renderState({
      mode: "live",
      section: "browser",
      nativeBrowser: stubNative,
      browserTabs: [baseTab],
      activeBrowserTabId: 7,
      browserBookmarks: [{ id: "bm1", url: baseTab.url, title: "Example Docs", createdAt: "2026-12-10T00:00:00Z" }],
      browserPrefs: { ...DEFAULT_BROWSER_PREFS, showBookmarksBar: true },
      browserExtensions: [fakeUboExt],
      browserTabMeta: { 7: { zoomFactor: 1.2, audible: true, muted: false } },
      browserFindOpen: true,
      browserFindResult: { tabId: 7, activeMatchOrdinal: 2, matches: 9, finalUpdate: true },
      browserPanel: "extensions",
      browserTargetUrl: "https://example.com/next-page",
    });

    const html = renderToStaticMarkup(<BrowserView />);
    expect(html).toContain('data-extension-button="bundled:ublock-origin"');
    expect(html).toContain(">12<");
    expect(html).toContain("data-bookmarks-bar");
    expect(html).toContain("data-find-bar");
    expect(html).toContain("2 / 9");
    expect(html).toContain("data-zoom-pill");
    expect(html).toContain("120%");
    // The audio indicator moved with the tabs into the sidebar (Arc-style), under Browser.
    expect(html).not.toContain('role="tablist"');
    const nav = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(nav).toMatch(/data-browser-tab="7"[\s\S]*title="Mute tab" aria-label="Mute [^"]+"/);
    expect(html).toContain('data-browser-panel="extensions"');
    expect(html).toContain("Dashboard &amp; Filter Lists");
    expect(html).toContain("data-target-url");
    expect(html).toMatch(/data-target-url="true"[^>]*pointer-events-none[^>]*absolute[^>]*bottom-0[^>]*left-0/);
    expect(html).not.toMatch(/data-target-url="true"[^>]*shrink-0/);
    expect(html).toContain("https://example.com/next-page");
  });

  test("native tab preload renders zero-layout-shift fixed overlays for hover link previews and frameless loading", () => {
    const preloadSrc = readFileSync(join(import.meta.dir, "..", "..", "electron/tab-preload.ts"), "utf8");
    const managerSrc = readFileSync(join(import.meta.dir, "..", "..", "electron/browser-manager.ts"), "utf8");
    expect(preloadSrc).toContain("EVENTS.tabTargetUrl");
    expect(preloadSrc).toContain("EVENTS.tabLoading");
    expect(preloadSrc).toContain('attachShadow({ mode: "closed" })');
    expect(preloadSrc).toContain('position: "fixed"');
    expect(preloadSrc).toContain('pointerEvents: "none"');
    expect(managerSrc).toContain("EVENTS.tabTargetUrl");
    expect(managerSrc).toContain("EVENTS.tabLoading");
  });

  test("Settings → Browser renders pre-installed uBlock Origin controls, unpacked extension loader, and browser prefs", () => {
    renderState({
      mode: "live",
      nativeBrowser: stubNative,
      browserExtensions: [fakeUboExt],
      browserPrefs: { ...DEFAULT_BROWSER_PREFS, searchEngine: "duckduckgo" },
      browserBookmarks: [],
      browserDownloads: [],
    });

    const settingsHtml = renderToStaticMarkup(<BrowserSettings />);
    expect(settingsHtml).toContain("uBlock Origin");
    expect(settingsHtml).toContain("Pre-installed");
    expect(settingsHtml).toContain("Dashboard &amp; Filter Lists");
    expect(settingsHtml).toContain("Logger");
    expect(settingsHtml).toContain("Load unpacked extension");
    expect(settingsHtml).toContain("Default search engine");
    expect(settingsHtml).toContain("Restore open browser tabs on startup");

    const layoutHtml = renderToStaticMarkup(<SettingsLayout tab="browser" onSelect={() => {}} />);
    expect(layoutHtml).toContain("Browser");
    expect(layoutHtml).toContain("uBlock Origin");
  });

  test("handleBrowserShortcut supports Find (⌘F), Bookmarks bar (⇧⌘B), History (⌘Y), and Downloads (⇧⌘J)", () => {
    useHelmStore.setState({
      mode: "live",
      section: "browser",
      overlayModalCount: 0,
      nativeBrowser: undefined,
      browserTabs: [baseTab],
      activeBrowserTabId: 7,
      browserFindOpen: false,
      browserPanel: undefined,
      browserPrefs: { ...DEFAULT_BROWSER_PREFS, showBookmarksBar: true },
    });

    expect(handleBrowserShortcut("f", useHelmStore.getState(), false)).toBe(true);
    expect(useHelmStore.getState().browserFindOpen).toBe(true);

    expect(handleBrowserShortcut("y", useHelmStore.getState(), false)).toBe(true);
    expect(useHelmStore.getState().browserPanel).toBe("history");

    expect(handleBrowserShortcut("j", useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState().browserPanel).toBe("downloads");

    expect(handleBrowserShortcut("b", useHelmStore.getState(), true)).toBe(true);
    expect(useHelmStore.getState().browserPrefs.showBookmarksBar).toBe(false);
  });

  test("ExtensionManager suppresses re-entrant selectTab echoes and openWebApp is idempotent", () => {
    const extSrc = readFileSync(join(import.meta.dir, "../../electron/extension-manager.ts"), "utf8");
    expect(extSrc).toContain("hostSyncDepth");
    expect(extSrc).toContain("if (this.hostSyncDepth > 0) return;");
    const bmSrc = readFileSync(join(import.meta.dir, "../../electron/browser-manager.ts"), "utf8");
    expect(bmSrc).toContain("if (!tab || tab.info.active) return;");

    let updateCalls = 0;
    const focusCalls: number[] = [];
    useHelmStore.setState({
      section: "board",
      activeAppId: undefined,
      activeAppTabs: {},
      appUnread: {},
      browserTabs: [
        { tabId: 1, appId: "app_slack", url: "https://app.slack.com", title: "Slack", pinned: false, active: false, loading: false, canGoBack: false, canGoForward: false, paused: false, agentActive: false },
        { tabId: 2, appId: "app_admin", url: "https://admin.example.com", title: "Admin", pinned: false, active: false, loading: false, canGoBack: false, canGoForward: false, paused: false, agentActive: false },
      ],
      nativeBrowser: {
        updateTab: async () => { updateCalls++; return { tab: useHelmStore.getState().browserTabs[0]!, tabs: useHelmStore.getState().browserTabs }; },
        focusTab: (tabId: number) => { focusCalls.push(tabId); },
      } as unknown as ReturnType<typeof useHelmStore.getState>["nativeBrowser"],
    });
    useHelmStore.getState().openWebApp("app_slack", 1);
    expect(updateCalls).toBe(1);
    expect(focusCalls).toEqual([]);
    // Repeated openWebApp for the already-active app & tab must not re-activate (no IPC echo)…
    useHelmStore.getState().openWebApp("app_slack", 1);
    expect(updateCalls).toBe(1);
    // …but it hands keyboard focus to the page so it isn't stranded on the sidebar button.
    expect(focusCalls).toEqual([1]);
    // Switching to another app still fires once.
    useHelmStore.getState().openWebApp("app_admin", 2);
    expect(updateCalls).toBe(2);
    expect(focusCalls).toEqual([1]);
    useHelmStore.getState().openWebApp("app_admin", 2);
    expect(updateCalls).toBe(2);
    expect(focusCalls).toEqual([1, 2]);
  });
});
