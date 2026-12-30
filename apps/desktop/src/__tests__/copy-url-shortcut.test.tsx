import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { PodBrowserTab } from "@helm/protocol";
import { copyableTabUrl, isCopyUrlShortcut, isShellShortcut } from "../lib/browser";
import { handleCopyUrlShortcut } from "../components/AppShell";
import { useHelmStore, type HelmState } from "../store/useHelmStore";

const key = (k: string, mods: Partial<{ meta: boolean; ctrl: boolean; alt: boolean; shift: boolean }> = {}) => ({
  key: k, metaKey: !!mods.meta, ctrlKey: !!mods.ctrl, altKey: !!mods.alt, shiftKey: !!mods.shift,
});

describe("⇧⌘C / Ctrl+Shift+C: key matching", () => {
  test("macOS: only ⌘ + Shift + C (no Alt, no Ctrl)", () => {
    expect(isCopyUrlShortcut(key("C", { meta: true, shift: true }), true)).toBe(true);
    expect(isCopyUrlShortcut(key("c", { meta: true, shift: true }), true)).toBe(true);
    expect(isCopyUrlShortcut(key("c", { meta: true }), true)).toBe(false); // bare ⌘C copies text
    expect(isCopyUrlShortcut(key("C", { meta: true, shift: true, alt: true }), true)).toBe(false);
    expect(isCopyUrlShortcut(key("C", { meta: true, shift: true, ctrl: true }), true)).toBe(false);
    expect(isCopyUrlShortcut(key("C", { ctrl: true, shift: true }), true)).toBe(false);
    expect(isCopyUrlShortcut(key("V", { meta: true, shift: true }), true)).toBe(false);
  });

  test("Linux / Windows: only Ctrl + Shift + C", () => {
    expect(isCopyUrlShortcut(key("C", { ctrl: true, shift: true }), false)).toBe(true);
    expect(isCopyUrlShortcut(key("c", { ctrl: true }), false)).toBe(false); // bare Ctrl+C copies text
    expect(isCopyUrlShortcut(key("C", { ctrl: true, shift: true, alt: true }), false)).toBe(false);
    expect(isCopyUrlShortcut(key("C", { meta: true, shift: true }), false)).toBe(false);
    expect(isCopyUrlShortcut(key("C", { shift: true }), false)).toBe(false);
  });

  test("the streamed BrowserCanvas keeps ⇧⌘C for Helm but still forwards bare ⌘C to the page", () => {
    expect(isShellShortcut(key("C", { meta: true, shift: true }))).toBe(true);
    expect(isShellShortcut(key("C", { ctrl: true, shift: true }))).toBe(true);
    expect(isShellShortcut(key("c", { meta: true }))).toBe(false);
    expect(isShellShortcut(key("c", { ctrl: true }))).toBe(false);
    expect(isShellShortcut(key("C", { meta: true, shift: true, alt: true }))).toBe(false);
  });

  test("blank pages have no URL to copy", () => {
    expect(copyableTabUrl("https://app.slack.com/client/T1")).toBe("https://app.slack.com/client/T1");
    expect(copyableTabUrl("about:blank")).toBeUndefined();
    expect(copyableTabUrl("  ")).toBeUndefined();
    expect(copyableTabUrl("")).toBeUndefined();
    expect(copyableTabUrl(undefined)).toBeUndefined();
  });
});

/* ------------------------------------------------------------------------ */
/* Shell focused: AppShell keydown → handleCopyUrlShortcut (renderer)        */
/* ------------------------------------------------------------------------ */

describe("⇧⌘C / Ctrl+Shift+C with the Helm shell focused (renderer)", () => {
  const initial: HelmState = { ...useHelmStore.getInitialState() };
  const writes: string[] = [];
  const nav = globalThis.navigator as unknown as { clipboard?: unknown };
  const realClipboard = Object.getOwnPropertyDescriptor(nav, "clipboard");
  beforeEach(() => {
    writes.length = 0;
    Object.defineProperty(nav, "clipboard", { configurable: true, value: { writeText: async (text: string) => { writes.push(text); } } });
  });
  afterEach(() => {
    useHelmStore.setState(initial, true);
    if (realClipboard) Object.defineProperty(nav, "clipboard", realClipboard);
    else delete nav.clipboard;
  });
  const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }) => PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const browserTabs = [
    tab({ tabId: 1, url: "https://example.com/page" }),
    tab({ tabId: 2, url: "https://app.slack.com/client/T1", appId: "app_slack" }),
    tab({ tabId: 3, url: "about:blank" }),
  ];

  test("Web App: copies the active app tab's URL and shows the Copied URL toast", async () => {
    useHelmStore.setState({ mode: "live", section: "app", activeAppId: "app_slack", browserTabs, notices: [] });
    expect(handleCopyUrlShortcut(useHelmStore.getState())).toBe(true);
    await flush();
    expect(writes).toEqual(["https://app.slack.com/client/T1"]);
    expect(useHelmStore.getState().notices).toEqual(["Copied URL"]);
  });

  test("Browser: copies the active Browser tab's URL", async () => {
    useHelmStore.setState({ mode: "live", section: "browser", activeBrowserTabId: 1, browserTabs, notices: [] });
    expect(handleCopyUrlShortcut(useHelmStore.getState())).toBe(true);
    await flush();
    expect(writes).toEqual(["https://example.com/page"]);
    expect(useHelmStore.getState().notices).toEqual(["Copied URL"]);
  });

  test("Board / Settings / blank tab: leaves the clipboard alone, silently", async () => {
    for (const section of ["board", "settings", "apps", "agents"] as const) {
      useHelmStore.setState({ mode: "live", section, activeBrowserTabId: 1, activeAppId: "app_slack", browserTabs, notices: [] });
      expect(handleCopyUrlShortcut(useHelmStore.getState())).toBe(false);
    }
    useHelmStore.setState({ mode: "live", section: "browser", activeBrowserTabId: 3, browserTabs, notices: [] });
    expect(handleCopyUrlShortcut(useHelmStore.getState())).toBe(false);
    useHelmStore.setState({ mode: "idle", section: "browser", activeBrowserTabId: 1, browserTabs, notices: [] });
    expect(handleCopyUrlShortcut(useHelmStore.getState())).toBe(false);
    await flush();
    expect(writes).toEqual([]);
    expect(useHelmStore.getState().notices).toEqual([]);
  });
});
