import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PodBrowserTab } from "@helm/protocol";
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
import { useDeveloperMode } from "../lib/dev-mode";
import { useHelmStore } from "../store/useHelmStore";
import { restoreServerState } from "./helpers/store";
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
  key: "bundled:ublock-origin",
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

afterEach(() => {
  useDeveloperMode.getState().resetForTests();
  useHelmStore.setState(initialStoreSnapshot, true);
  restoreServerState(useHelmStore.getInitialState(), initialStoreSnapshot);
});

describe("Basic browser features & uBlock Origin extension support", () => {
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
    expect(html).toContain("data-zoom-pill");
    expect(html).toContain("120%");
    // The audio indicator is on the sidebar tab row, not in the view.
    const nav = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(nav).toMatch(/data-browser-tab="7"[\s\S]*title="Mute tab" aria-label="Mute [^"]+"/);
    expect(html).toContain('data-browser-panel="extensions"');
    expect(html).toContain("Dashboard &amp; Filter Lists");
    expect(html).toContain("data-target-url");
    expect(html).toContain("https://example.com/next-page");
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

    const settingsOffHtml = renderToStaticMarkup(<BrowserSettings />);
    expect(settingsOffHtml).toContain("uBlock Origin");
    expect(settingsOffHtml).toContain("Pre-installed");
    expect(settingsOffHtml).toContain("Dashboard &amp; Filter Lists");
    expect(settingsOffHtml).toContain("Logger");
    expect(settingsOffHtml).not.toContain("Load unpacked extension");
    expect(settingsOffHtml).toContain("Default search engine");
    expect(settingsOffHtml).toContain("Restore open browser tabs on startup");

    useDeveloperMode.getState().setDeveloperMode(true);
    const settingsHtml = renderToStaticMarkup(<BrowserSettings />);
    expect(settingsHtml).toContain("Load unpacked extension");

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
