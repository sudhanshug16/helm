import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, nowIso, PodBrowserTab, type AgentId, type AgentRole, type WebApp, helmAgentTemplate } from "@helm/protocol";
import {
  handleScopeStepUpShortcut,
  handleSectionNumberShortcut,
  handleSidebarNumberShortcut,
  shellBlurKeepsNavModifier,
  trackNavModifier,
} from "../components/AppShell";
import { browserTabMenuEntries, runBrowserTabMenuAction } from "../components/BrowserTabMenu";
import { PrimaryNav } from "../components/SidebarNav";
import { isShellShortcut } from "../lib/browser";
import type { DesktopBrowserApi } from "../lib/desktop-bridge";
import {
  effectiveNavScope, isScopeStepUpShortcut, lockedScopeItem, navDoubleTap, navModifierHeldAfter,
  NavScopeLockScheduler, resolveScopedNumber, SCOPE_LOCK_DEBOUNCE_MS, scopeItemOf, shortcutKeycap, stepUpLabel, type NavScopeLockTimers,
} from "../lib/nav-scope";
import { emptyPinnedPlacesState } from "../lib/places";
import { navScopeLock, useHelmStore, type HelmState } from "../store/useHelmStore";
import { BrowserView } from "../views/BrowserView";
import { storeHarness } from "./helpers/store";
import { installMockElectron } from "./mock-electron";

const HELM_ROLE = helmAgentTemplate();
const { serverState, initial, renderState } = storeHarness();

function fakeClock(): NavScopeLockTimers & { advance(ms: number): void; size(): number } {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimer: (fn, ms) => { timers.set(++seq, { at: now + ms, fn }); return seq; },
    clearTimer: (handle) => { timers.delete(handle as number); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
    size: () => timers.size,
  };
}

let clock = fakeClock();
beforeEach(() => {
  clock = fakeClock();
  navScopeLock.useTimers(clock);
});
afterEach(() => {
  navScopeLock.useTimers();
  navDoubleTap.useClock();
  Object.assign(serverState, initial);
  useHelmStore.setState({ ...initial, pinnedPlaces: emptyPinnedPlacesState(), attachedChats: {} }, true);
});

const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };
const gmailApp: WebApp = { id: "app_gmail", name: "Gmail", url: "https://mail.google.com/", order: 1, createdAt: nowIso() };
const orchestrator: AgentRole = { ...HELM_ROLE, id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };

const slackMain = tab({ tabId: 10, appId: "app_slack", title: "Slack | #ops", url: "https://app.slack.com/client/T1/C1" });
const slackSub = tab({ tabId: 11, appId: "app_slack", title: "Slack | #eng", url: "https://app.slack.com/client/T1/C2" });
const gmailMain = tab({ tabId: 20, appId: "app_gmail", title: "Inbox", url: "https://mail.google.com/" });
const docs = tab({ tabId: 30, title: "Docs", url: "https://docs.example.com/" });
const news = tab({ tabId: 31, title: "News", url: "https://news.example.com/" });
const mail = tab({ tabId: 32, title: "Pinned mail", url: "https://fastmail.com/", pinned: true });

function liveShell(patch: Partial<HelmState> = {}) {
  const activated: number[] = [];
  renderState({
    mode: "live", webApps: [slackApp, gmailApp], roles: [orchestrator], defaultRoleId: orchestrator.id, threads: [],
    sidebarOrder: [], pinnedPlaces: emptyPinnedPlacesState(), attachedChats: {},
    browserTabs: [slackMain, slackSub, gmailMain, docs, news, mail],
    updateBrowserTab: (async (input: { tabId: number }) => { activated.push(input.tabId); return useHelmStore.getState().browserTabs.find((t) => t.tabId === input.tabId)!; }) as HelmState["updateBrowserTab"],
    ...patch,
  });
  return {
    run: (key: string) => handleSectionNumberShortcut(key, useHelmStore.getState()),
    activated,
    get: () => useHelmStore.getState(),
  };
}

const cmdEsc = { key: "Escape", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
const ctrlEsc = { key: "Escape", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
const plainEsc = { key: "Escape", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };

describe("lib/nav-scope pure helpers", () => {
  test("effectiveNavScope & resolveScopedNumber pure rules", () => {
    expect(effectiveNavScope({ section: "app", activeAppId: "app_slack", browserTabs: [slackMain, slackSub], navScope: "item" })).toBe("item");
    expect(effectiveNavScope({ section: "app", activeAppId: "app_gmail", browserTabs: [gmailMain], navScope: "item" })).toBe("global");
    expect(lockedScopeItem({ section: "browser", browserTabs: [docs, news, mail], navScope: "item" })?.kind).toBe("browser");
    expect(scopeItemOf({ section: "browser", browserTabs: [docs, mail] })?.tabs.map((t) => (t as PodBrowserTab).tabId)).toEqual([32, 30]);
    expect(resolveScopedNumber("1", { section: "app", activeAppId: "app_slack", browserTabs: [slackMain, slackSub], navScope: "item" })).toEqual({ kind: "tab", tab: slackMain });
    expect(resolveScopedNumber("3", { section: "app", activeAppId: "app_slack", browserTabs: [slackMain, slackSub], navScope: "item" })).toBe("noop");
    expect(shortcutKeycap(0, "⌘")).toBe("⌘1");
    expect(shortcutKeycap(0, "Ctrl")).toBe("Ctrl+1");
    expect(stepUpLabel("⌘")).toBe("double-tap ⌘");
  });

  test("isScopeStepUpShortcut matches only platform mod+Escape", () => {
    expect(isScopeStepUpShortcut(cmdEsc, true)).toBe(true);
    expect(isScopeStepUpShortcut(ctrlEsc, true)).toBe(false);
    expect(isScopeStepUpShortcut(ctrlEsc, false)).toBe(true);
    expect(isScopeStepUpShortcut(plainEsc, true)).toBe(false);
    expect(isShellShortcut({ key: "Escape", metaKey: true, ctrlKey: false, altKey: false })).toBe(true);
  });

  test("NavScopeLockScheduler timers", () => {
    const timers = fakeClock();
    let commits = 0;
    const lock = new NavScopeLockScheduler({ commit: () => { commits++; }, ...timers });
    lock.request(false);
    timers.advance(SCOPE_LOCK_DEBOUNCE_MS - 1);
    expect(commits).toBe(0);
    timers.advance(1);
    expect(commits).toBe(1);
    lock.cancel();
    expect(timers.size()).toBe(0);
  });
});

describe("Flat unambiguous ⌘1–9 (Places) vs ⌃1–9 (Sidebar Tabs & Chats)", () => {
  test("⌘1–9 ALWAYS targets fixed Top Places even while viewing a multi-tab Web App or Browser tab (zero modal lock)", () => {
    // Default Places: Slack (1), Gmail (2), Board (3), Apps (4)
    const { run, get } = liveShell({ section: "app", activeAppId: "app_slack", activeAppTabs: { app_slack: 10 } });
    expect(run("2")).toBe(true);
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_gmail" });
    expect(run("3")).toBe(true);
    expect(get().section).toBe("board");
    expect(run("1")).toBe(true);
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_slack" });
    // Even after waiting 2000ms, ⌘3 STILL opens Board (no hidden 650ms lock hijacking ⌘1–9!).
    clock.advance(2000);
    expect(run("3")).toBe(true);
    expect(get().section).toBe("board");
  });

  test("⌃1–9 jumps directly to sidebar Browser tabs in pinned-first order without affecting ⌘1–9", () => {
    const { activated, get } = liveShell({ section: "board" });
    const ctrl = (key: string) => ({ key, metaKey: false, ctrlKey: true, altKey: false, shiftKey: false });
    // Pinned mail (32) is ⌃1, Docs (30) is ⌃2, News (31) is ⌃3.
    expect(handleSidebarNumberShortcut(ctrl("1"), get(), true)).toBe(true);
    expect(get()).toMatchObject({ section: "browser", activeBrowserTabId: 32 });
    expect(handleSidebarNumberShortcut(ctrl("2"), get(), true)).toBe(true);
    expect(get()).toMatchObject({ section: "browser", activeBrowserTabId: 30 });
    expect(activated).toEqual([32, 30]);
  });
});

describe("Electron BrowserManager.handleInput shortcut & modifier forwarding", () => {
  installMockElectron();
  let proto: Record<string, (...args: unknown[]) => unknown>;
  const realPlatform = process.platform;
  beforeAll(async () => {
    const { BrowserManager } = await import("../../electron/browser-manager");
    proto = BrowserManager.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  });
  afterAll(() => { Object.defineProperty(process, "platform", { value: realPlatform }); });

  function harness(platform: "darwin" | "linux") {
    Object.defineProperty(process, "platform", { value: platform });
    const sent: { channel: string; payload: unknown }[] = [];
    let shellFocused = 0;
    let stopped = 0;
    const page = {
      info: { tabId: 7, url: "https://example.com/" },
      view: { webContents: { isDestroyed: () => false, getURL: () => "https://example.com/", isLoading: () => true, stop: () => { stopped++; } } },
    };
    const self = Object.assign(Object.create(proto), {
      disposed: false,
      visibleId: 7,
      popouts: new Map(),
      win: {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          focus: () => { shellFocused++; },
          send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
        },
      },
      focus: { focusShell: () => { shellFocused++; } },
    });
    const press = (input: Record<string, unknown>) => {
      let prevented = false;
      proto.handleInput!.call(self, page, { preventDefault: () => { prevented = true; } }, {
        type: "keyDown", meta: false, control: false, alt: false, shift: false, isAutoRepeat: false, ...input,
      });
      return prevented;
    };
    return { self, sent, press, shellFocused: () => shellFocused, stopped: () => stopped };
  }

  test("macOS: bare ⌘ and bare ⌃ keyDown/keyUp are both mirrored cleanly to the shell, never prevented", () => {
    const h = harness("darwin");
    expect(h.press({ key: "Meta", meta: true })).toBe(false);
    expect(h.press({ key: "Meta", meta: true, isAutoRepeat: true })).toBe(false);
    expect(h.press({ type: "keyUp", key: "Meta", meta: false })).toBe(false);
    expect(h.press({ key: "Control", control: true })).toBe(false);
    expect(h.press({ type: "keyUp", key: "Control", control: false })).toBe(false);
    expect(h.sent).toEqual([
      { channel: "helm-shell-shortcut", payload: { key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, kind: "keydown" } },
      { channel: "helm-shell-shortcut", payload: { key: "Meta", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, kind: "keyup" } },
      { channel: "helm-shell-shortcut", payload: { key: "Control", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, kind: "keydown" } },
      { channel: "helm-shell-shortcut", payload: { key: "Control", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, kind: "keyup" } },
    ]);
    expect(h.shellFocused()).toBe(0);
  });

  test("Linux: bare Ctrl keyDown/keyUp is mirrored; Meta is ignored", () => {
    const h = harness("linux");
    expect(h.press({ key: "Control", control: true })).toBe(false);
    expect(h.press({ key: "Control", control: true, isAutoRepeat: true })).toBe(false);
    expect(h.press({ type: "keyUp", key: "Control", control: false })).toBe(false);
    expect(h.press({ key: "Meta", meta: true })).toBe(false);
    expect(h.sent).toEqual([
      { channel: "helm-shell-shortcut", payload: { key: "Control", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, kind: "keydown" } },
      { channel: "helm-shell-shortcut", payload: { key: "Control", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, kind: "keyup" } },
    ]);
  });

  test("plain Escape stays with the page; ⌘Escape is forwarded", () => {
    const h = harness("darwin");
    expect(h.press({ key: "Escape" })).toBe(false);
    expect(h.stopped()).toBe(1);
    const { get } = liveShell({ section: "browser" });
    expect(handleScopeStepUpShortcut(h.sent[0]!.payload as typeof plainEsc, get(), true)).toBe(false);
    expect(h.press({ key: "Escape", meta: true })).toBe(true);
    expect(handleScopeStepUpShortcut(cmdEsc, get(), true)).toBe(true);
  });

  test("modifier tracking and shellBlurKeepsNavModifier", () => {
    const meta = (type: string, key: string, metaKey: boolean) => ({ type, key, metaKey, ctrlKey: false });
    expect(navModifierHeldAfter(meta("keydown", "Meta", true), true)).toBe(true);
    expect(navModifierHeldAfter(meta("keyup", "Meta", false), true)).toBe(false);
    const { get } = liveShell({ section: "board" });
    expect(trackNavModifier({ type: "keydown", key: "Meta", metaKey: true, ctrlKey: false }, get(), true)).toBe(true);
    expect(get().navModHeld).toBe(true);
    expect(trackNavModifier({ type: "keyup", key: "Meta", metaKey: false, ctrlKey: false }, get(), true)).toBe(true);
    expect(get().navModHeld).toBe(false);
    const native = {} as DesktopBrowserApi;
    expect(shellBlurKeepsNavModifier({ nativeBrowser: native, section: "app", overlayModalCount: 0 })).toBe(true);
    expect(shellBlurKeepsNavModifier({ nativeBrowser: native, section: "board", overlayModalCount: 0 })).toBe(false);
  });
});

describe("BrowserView & right-click tab menu", () => {
  test("BrowserView keeps flat chrome in main window (tabs live in left sidebar); start page keeps New tab header", () => {
    renderState({ mode: "live", section: "browser", browserTabs: [docs, news], activeBrowserTabId: 30 });
    let html = renderToStaticMarkup(<BrowserView />);
    expect(html).not.toContain("data-horizontal-tab-bar");
    expect(html).toContain('data-browser-chrome="true"');
    expect(html).toContain('data-toolbar-ask-helm="true"');
    renderState({ browserTabs: [], activeBrowserTabId: undefined });
    html = renderToStaticMarkup(<BrowserView />);
    expect(html).toContain('data-browser-chrome="empty"');
    expect(html).toContain('aria-label="New tab"');
    expect(html).toContain('aria-label="Open URL"');
  });

  test("right-click menu entries follow pinned-first order and run on the right tab", async () => {
    const calls: string[] = [];
    liveShell({
      browserTabs: [docs, news, mail],
      closeBrowserTab: (async (tabId: number) => { calls.push(`close:${tabId}`); }) as HelmState["closeBrowserTab"],
      updateBrowserTab: (async (input: { tabId: number; pinned?: boolean }) => { calls.push(`pin:${input.tabId}:${input.pinned}`); return docs; }) as HelmState["updateBrowserTab"],
    });
    const labels = (entries: ReturnType<typeof browserTabMenuEntries>) =>
      entries.flatMap((entry) => (entry.type === "item" ? [`${entry.label}${entry.enabled ? "" : " (off)"}`] : []));
    expect(labels(browserTabMenuEntries(docs))).toContain("Close tabs to the right");
    expect(labels(browserTabMenuEntries(news))).toContain("Close tabs to the right (off)");
    runBrowserTabMenuAction("close", news);
    runBrowserTabMenuAction("pin", docs);
    await Promise.resolve();
    expect(calls).toEqual(["close:31", "pin:30:true"]);
  });

  test("PrimaryNav legacy export still renders cleanly", () => {
    renderState({ mode: "live", section: "board", webApps: [slackApp], browserTabs: [slackMain, docs, mail] });
    const html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(html).toContain('data-browser-tab="32"');
  });
});
