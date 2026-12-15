import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PodBrowserTab } from "@helm/protocol";
import { copyableTabUrl, isCopyUrlShortcut, isShellShortcut } from "../lib/browser";
import { handleCopyUrlShortcut } from "../components/AppShell";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { installMockElectron, mockClipboardWrites } from "./mock-electron";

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
/* Focused native page: BrowserManager.handleInput (main process)            */
/* ------------------------------------------------------------------------ */

describe("⇧⌘C / Ctrl+Shift+C inside a focused tab (main process)", () => {
  installMockElectron();
  type Handler = (this: unknown, tab: unknown, event: { preventDefault(): void }, input: Record<string, unknown>) => void;
  let proto: { handleInput: Handler; copyTabUrl: (tab: unknown) => void };
  const realPlatform = process.platform;

  beforeAll(async () => {
    proto = (await import("../../electron/browser-manager")).BrowserManager.prototype as unknown as typeof proto;
  });
  beforeEach(() => { mockClipboardWrites.length = 0; });
  afterAll(() => { Object.defineProperty(process, "platform", { value: realPlatform }); });

  function harness(opts: { url?: string; appId?: string; visible?: boolean; poppedOut?: boolean; platform?: NodeJS.Platform } = {}) {
    Object.defineProperty(process, "platform", { value: opts.platform ?? "linux" });
    const sent: { channel: string; payload: unknown }[] = [];
    const popSent: { channel: string; payload: unknown }[] = [];
    let shellFocused = 0;
    let pageFocused = 0;
    const url = opts.url ?? "https://app.slack.com/client/T1/C2";
    const tab = {
      info: { tabId: 7, url, appId: opts.appId },
      view: {
        webContents: {
          isDestroyed: () => false,
          getURL: () => url,
          isLoading: () => false,
          focus: () => { pageFocused++; },
          navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        },
      },
    };
    // A popped-out Web App lives in its own shell window, showing tab 7.
    const popWin = { isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => popSent.push({ channel, payload }) } };
    const self = Object.assign(Object.create(proto), {
      disposed: false,
      visibleId: opts.visible === false || opts.poppedOut ? undefined : 7,
      popouts: new Map(opts.poppedOut ? [["app:app_slack", { key: "app:app_slack", window: popWin, visibleId: 7 }]] : []),
      win: { isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } },
      focusShell: () => { shellFocused++; },
      setZoom: () => {},
    });
    const press = (input: Partial<{ key: string; meta: boolean; control: boolean; alt: boolean; shift: boolean; isAutoRepeat: boolean }>) => {
      let prevented = false;
      const event = { preventDefault: () => { prevented = true; } };
      proto.handleInput.call(self, tab, event, { type: "keyDown", meta: false, control: false, alt: false, shift: false, isAutoRepeat: false, ...input });
      return prevented;
    };
    return { press, sent, popSent, shellFocused: () => shellFocused, pageFocused: () => pageFocused };
  }
  test("Web App tab (Linux): Ctrl+Shift+C copies the live URL, toasts in the shell, and keeps focus on the page", () => {
    const h = harness({ appId: "app_slack" });
    expect(h.press({ key: "C", control: true, shift: true })).toBe(true);
    expect(mockClipboardWrites).toEqual(["https://app.slack.com/client/T1/C2"]);
    expect(h.sent).toEqual([{ channel: "helm-browser-url-copied", payload: { url: "https://app.slack.com/client/T1/C2" } }]);
    expect(h.shellFocused()).toBe(0);
    // Not forwarded as a generic shell shortcut either (the renderer would otherwise copy a second time).
    expect(h.sent.some((item) => item.channel === "helm-shell-shortcut")).toBe(false);
  });

  test("Browser tab (macOS): ⇧⌘C copies, without stealing focus", () => {
    const h = harness({ url: "https://example.com/docs?q=1", platform: "darwin" });
    expect(h.press({ key: "C", meta: true, shift: true })).toBe(true);
    expect(mockClipboardWrites).toEqual(["https://example.com/docs?q=1"]);
    expect(h.shellFocused()).toBe(0);
    // Ctrl+Shift+C on macOS is not the shortcut.
    mockClipboardWrites.length = 0;
    expect(h.press({ key: "C", control: true, shift: true })).toBe(false);
    expect(mockClipboardWrites).toEqual([]);
  });

  test("bare Ctrl+C / ⌘C and Ctrl+Alt+Shift+C are left to the page", () => {
    const linux = harness();
    expect(linux.press({ key: "c", control: true })).toBe(false);
    expect(linux.press({ key: "C", control: true, alt: true, shift: true })).toBe(false);
    const mac = harness({ platform: "darwin" });
    expect(mac.press({ key: "c", meta: true })).toBe(false);
    expect(mac.press({ key: "C", meta: true, alt: true, shift: true })).toBe(false);
    expect(mockClipboardWrites).toEqual([]);
    expect(linux.sent).toEqual([]);
    expect(mac.sent).toEqual([]);
    expect(linux.shellFocused() + mac.shellFocused()).toBe(0);
  });

  test("popped-out Web App window: copies to the OS clipboard and toasts in the pop-out, never the hidden main window", () => {
    const h = harness({ appId: "app_slack", poppedOut: true });
    expect(h.press({ key: "C", control: true, shift: true })).toBe(true);
    expect(mockClipboardWrites).toEqual(["https://app.slack.com/client/T1/C2"]);
    expect(h.sent).toEqual([]);
    expect(h.popSent).toEqual([{ channel: "helm-browser-url-copied", payload: { url: "https://app.slack.com/client/T1/C2" } }]);
    expect(h.shellFocused()).toBe(0);
  });

  test("never copies about:blank, a hidden tab, or on key auto-repeat", () => {
    expect(harness({ url: "about:blank" }).press({ key: "C", control: true, shift: true })).toBe(true);
    expect(harness({ visible: false }).press({ key: "C", control: true, shift: true })).toBe(true);
    expect(harness().press({ key: "C", control: true, shift: true, isAutoRepeat: true })).toBe(true);
    expect(mockClipboardWrites).toEqual([]);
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
    for (const section of ["board", "settings", "inbox", "agents"] as const) {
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

  test("wiring: shell keydown, main-process toast, palette entry, and no menu accelerator owns ⇧⌘C", () => {
    const root = join(import.meta.dir, "..", "..");
    const shell = readFileSync(join(root, "src/components/AppShell.tsx"), "utf8");
    // Checked before ⌘P / ⌘J / browser shortcuts, so Shift+C never falls through to them.
    expect(shell.indexOf("isCopyUrlShortcut(event, macKeys)")).toBeGreaterThan(-1);
    expect(shell.indexOf("isCopyUrlShortcut(event, macKeys)")).toBeLessThan(shell.indexOf("handleBrowserShortcut(key, useHelmStore.getState(), event.shiftKey)"));
    const store = readFileSync(join(root, "src/store/useHelmStore.ts"), "utf8");
    expect(store).toContain('api.onUrlCopied?.(() => get().notify("Copied URL"))');
    const preload = readFileSync(join(root, "electron/preload.ts"), "utf8");
    expect(preload).toContain("onUrlCopied: (listener) => subscribe(EVENTS.browserUrlCopied, listener)");
    const palette = readFileSync(join(root, "src/components/CommandPalette.tsx"), "utf8");
    expect(palette).toContain('title: "Copy current URL", meta: `⇧${modKey}C`');
    const main = readFileSync(join(root, "electron/main.ts"), "utf8");
    expect(main).not.toMatch(/accelerator:\s*["'`][^"'`]*Shift\+C/i);
  });
});
