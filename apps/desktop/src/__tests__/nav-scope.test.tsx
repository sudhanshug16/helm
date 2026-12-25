import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, nowIso, PodBrowserTab, type AgentId, type AgentRole, type Thread, type WebApp, helmAgentTemplate } from "@helm/protocol";
import { handleScopeStepUpShortcut, handleSectionNumberShortcut, shellBlurKeepsNavModifier, trackNavModifier } from "../components/AppShell";
import { browserTabMenuEntries, runBrowserTabMenuAction } from "../components/BrowserTabMenu";
import { AgentsNav, NavScopeFrame, PrimaryNav } from "../components/SidebarNav";
import { isShellShortcut } from "../lib/browser";
import type { DesktopBrowserApi } from "../lib/desktop-bridge";
import {
  effectiveNavScope, isScopeStepUpShortcut, lockedScopeItem, NAV_DOUBLE_TAP_MS, navDoubleTap, navModifierHeldAfter, NavModifierDoubleTap, navScopeDisplay,
  NavScopeLockScheduler, resolveScopedNumber, SCOPE_LOCK_DEBOUNCE_MS, scopeItemOf, shortcutKeycap, stepUpLabel, type NavScopeLockTimers,
} from "../lib/nav-scope";
import { modKey } from "../lib/presentation";
import { navScopeLock, useHelmStore, type HelmState } from "../store/useHelmStore";
import { BrowserView } from "../views/BrowserView";
import { storeHarness } from "./helpers/store";
import { installMockElectron } from "./mock-electron";

const HELM_ROLE = helmAgentTemplate();

const { serverState, initial, renderState } = storeHarness();

/** Deterministic clock for the debounced ⌘1–9 lock. */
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
/** Wall clock for the shell's double-tap ⌘ detector. */
let tapNow = 1_000;
beforeEach(() => {
  clock = fakeClock();
  navScopeLock.useTimers(clock);
  tapNow = 1_000;
  navDoubleTap.useClock(() => tapNow);
});
afterEach(() => {
  navScopeLock.useTimers();
  navDoubleTap.useClock();
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };
const gmailApp: WebApp = { id: "app_gmail", name: "Gmail", url: "https://mail.google.com/", order: 1, createdAt: nowIso() };
const orchestrator: AgentRole = { ...HELM_ROLE, id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };

// Default sidebar order: Slack (1), Gmail (2), Browser (3), Board (4), Automations (5), then Agents (6…).
const slackMain = tab({ tabId: 10, appId: "app_slack", title: "Slack | #ops", url: "https://app.slack.com/client/T1/C1" });
const slackSub = tab({ tabId: 11, appId: "app_slack", title: "Slack | #eng", url: "https://app.slack.com/client/T1/C2" });
const gmailMain = tab({ tabId: 20, appId: "app_gmail", title: "Inbox", url: "https://mail.google.com/" });
const docs = tab({ tabId: 30, title: "Docs", url: "https://docs.example.com/" });
const news = tab({ tabId: 31, title: "News", url: "https://news.example.com/" });
const mail = tab({ tabId: 32, title: "Pinned mail", url: "https://fastmail.com/", pinned: true });

/** A live shell whose tab selections are recorded instead of going over the wire. */
function liveShell(patch: Partial<HelmState> = {}) {
  const activated: number[] = [];
  renderState({
    mode: "live", webApps: [slackApp, gmailApp], roles: [orchestrator], defaultRoleId: orchestrator.id, threads: [], sidebarOrder: [],
    browserTabs: [slackMain, slackSub, gmailMain, docs, news, mail],
    updateBrowserTab: (async (input: { tabId: number }) => { activated.push(input.tabId); return useHelmStore.getState().browserTabs.find((t) => t.tabId === input.tabId)!; }) as HelmState["updateBrowserTab"],
    ...patch,
  });
  // The real shell feeds the number keydown through `trackNavModifier` first, which makes that ⌘ hold a chord.
  const run = (key: string) => {
    navDoubleTap.markChorded();
    return handleSectionNumberShortcut(key, useHelmStore.getState());
  };
  return { run, activated, get: () => useHelmStore.getState() };
}

/** Physical ⌘ (macOS) / Ctrl (Linux) presses and releases as the shell sees them. */
const cmdDown = () => trackNavModifier({ type: "keydown", key: "Meta", metaKey: true, ctrlKey: false }, useHelmStore.getState(), true);
const cmdUp = () => trackNavModifier({ type: "keyup", key: "Meta", metaKey: false, ctrlKey: false }, useHelmStore.getState(), true);

const cmdEsc = { key: "Escape", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
const ctrlEsc = { key: "Escape", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };
const plainEsc = { key: "Escape", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };

/* ------------------------------------------------------------------------ */
/* 1. Effective scope                                                        */
/* ------------------------------------------------------------------------ */

describe("effective ⌘1–9 scope", () => {
  const base = { browserTabs: [slackMain, slackSub, gmailMain, docs, news, mail], navScope: "item" as const };

  test("auto item on a 2+-tab Web App or a 2+-tab Browser", () => {
    expect(effectiveNavScope({ ...base, section: "app", activeAppId: "app_slack" })).toBe("item");
    expect(effectiveNavScope({ ...base, section: "browser" })).toBe("item");
    expect(lockedScopeItem({ ...base, section: "app", activeAppId: "app_slack" })).toEqual({ kind: "app", appId: "app_slack", tabs: [slackMain, slackSub] });
    // Browser tabs in sidebar order: pinned first, Web App tabs excluded.
    const browser = scopeItemOf({ ...base, section: "browser" });
    expect(browser?.kind === "browser" && browser.tabs.map((t) => t.tabId)).toEqual([32, 30, 31]);
  });

  test("auto global on Board / Agents, a 1-tab Web App or a 1-tab Browser", () => {
    for (const section of ["board", "agents", "apps", "clips", "memory", "settings"]) {
      expect(effectiveNavScope({ ...base, section })).toBe("global");
    }
    expect(effectiveNavScope({ ...base, section: "app", activeAppId: "app_gmail" })).toBe("global");
    expect(effectiveNavScope({ ...base, section: "browser", browserTabs: [slackMain, docs] })).toBe("global");
    expect(effectiveNavScope({ ...base, section: "browser", browserTabs: [] })).toBe("global");
  });

  test("an explicit step-up keeps a multi-tab item global", () => {
    expect(effectiveNavScope({ ...base, navScope: "global", section: "browser" })).toBe("global");
  });

  test("store: entering items requests item scope; top-level sections request global", () => {
    const { get } = liveShell({ section: "board", navScope: "global" });
    get().openBrowser(30);
    expect(get().navScope).toBe("item");
    expect(effectiveNavScope(get())).toBe("item");
    get().navigate("memory");
    expect(get().navScope).toBe("global");
    get().openWebApp("app_slack");
    expect(get().navScope).toBe("item");
    expect(effectiveNavScope(get())).toBe("item");
    // Re-selecting the app already on screen still re-locks after a step-up.
    get().setNavScope("global");
    get().openWebApp("app_slack");
    expect(get().navScope).toBe("item");
  });

  test("store: opening a 2nd tab in the Browser on screen locks onto it", async () => {
    const opened = tab({ tabId: 40, title: "New" });
    const native = {
      openTab: async () => ({ tab: opened, tabs: [docs, opened] }),
    } as unknown as DesktopBrowserApi;
    const { get } = liveShell({ section: "browser", browserTabs: [docs], activeBrowserTabId: 30, navScope: "global", nativeBrowser: native });
    expect(effectiveNavScope(get())).toBe("global");
    await get().openBrowserTab({ activate: true });
    expect(get().navScope).toBe("item");
    expect(effectiveNavScope(get())).toBe("item");
  });
});

/* ------------------------------------------------------------------------ */
/* 2. Strict lock in item scope                                              */
/* ------------------------------------------------------------------------ */

describe("strict lock: ⌘1–9 inside a multi-tab item", () => {
  test("Web App: ⌘1 = main tab, ⌘2 = first sub-tab, ⌘3 on a 2-tab app does nothing", () => {
    const { run, get } = liveShell({ section: "app", activeAppId: "app_slack", activeAppTabs: { app_slack: 10 } });
    expect(run("2")).toBe(true);
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_slack", activeAppTabs: { app_slack: 11 } });
    expect(run("1")).toBe(true);
    expect(get().activeAppTabs.app_slack).toBe(10);
    // ⌘3 is consumed but stays inside Slack — it does NOT jump to global item #3 (Browser).
    expect(run("3")).toBe(true);
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_slack", activeAppTabs: { app_slack: 10 } });
    expect(run("9")).toBe(true);
    expect(get().section).toBe("app");
  });

  test("Browser: numbers follow the sidebar order (pinned first) and activate the tab", () => {
    const { run, get, activated } = liveShell({ section: "browser", activeBrowserTabId: 30 });
    expect(run("1")).toBe(true);
    expect(get().activeBrowserTabId).toBe(32);
    expect(run("3")).toBe(true);
    expect(get().activeBrowserTabId).toBe(31);
    expect(activated).toEqual([32, 31]);
    expect(run("4")).toBe(true); // past the last tab: nothing happens
    expect(get()).toMatchObject({ section: "browser", activeBrowserTabId: 31 });
  });
});

/* ------------------------------------------------------------------------ */
/* 3. ⌘Escape / Ctrl+Escape steps up                                         */
/* ------------------------------------------------------------------------ */

describe("⌘Escape / Ctrl+Escape steps up to global", () => {
  test("key matching: platform modifier + Escape only; plain Escape never matches", () => {
    expect(isScopeStepUpShortcut(cmdEsc, true)).toBe(true);
    expect(isScopeStepUpShortcut(ctrlEsc, false)).toBe(true);
    expect(isScopeStepUpShortcut(ctrlEsc, true)).toBe(false);
    expect(isScopeStepUpShortcut(cmdEsc, false)).toBe(false);
    expect(isScopeStepUpShortcut(plainEsc, true)).toBe(false);
    expect(isScopeStepUpShortcut(plainEsc, false)).toBe(false);
    expect(isScopeStepUpShortcut({ ...cmdEsc, shiftKey: true }, true)).toBe(false);
    expect(isScopeStepUpShortcut({ ...cmdEsc, altKey: true }, true)).toBe(false);
    expect(stepUpLabel("⌘")).toBe("double-tap ⌘");
    expect(stepUpLabel("Ctrl")).toBe("double-tap Ctrl");
  });

  test("shell handler: ⌘Esc steps up, plain Escape leaves the scope alone", () => {
    const { get } = liveShell({ section: "browser", activeBrowserTabId: 30 });
    expect(effectiveNavScope(get())).toBe("item");
    expect(handleScopeStepUpShortcut(plainEsc, get(), true)).toBe(false);
    expect(get().navScope).toBe("item");
    expect(handleScopeStepUpShortcut(cmdEsc, get(), true)).toBe(true);
    expect(get().navScope).toBe("global");
    expect(effectiveNavScope(get())).toBe("global");
    expect(navScopeDisplay(get())).toBe("stepped-up");
  });

  test("shell handler: Ctrl+Escape on Linux / Windows", () => {
    const { get } = liveShell({ section: "app", activeAppId: "app_slack" });
    expect(handleScopeStepUpShortcut(ctrlEsc, get(), false)).toBe(true);
    expect(get().navScope).toBe("global");
  });

  test("the streamed BrowserCanvas keeps ⌘Esc / Ctrl+Esc for Helm but plain Escape goes to the page", () => {
    expect(isShellShortcut(cmdEsc)).toBe(true);
    expect(isShellShortcut(ctrlEsc)).toBe(true);
    expect(isShellShortcut(plainEsc)).toBe(false);
  });

  describe("focused native tab (BrowserManager.handleInput)", () => {
    installMockElectron();
    type Handler = (this: unknown, tab: unknown, event: { preventDefault(): void }, input: Record<string, unknown>) => void;
    let handleInput: Handler;
    let proto: object;
    const realPlatform = process.platform;
    beforeAll(async () => {
      proto = (await import("../../electron/browser-manager")).BrowserManager.prototype;
      handleInput = (proto as unknown as { handleInput: Handler }).handleInput;
    });
    afterAll(() => { Object.defineProperty(process, "platform", { value: realPlatform }); });

    function harness(platform: NodeJS.Platform) {
      Object.defineProperty(process, "platform", { value: platform });
      const sent: { channel: string; payload: unknown }[] = [];
      let shellFocused = 0;
      let stopped = 0;
      const page = {
        info: { tabId: 7, url: "https://example.com/" },
        view: { webContents: { isDestroyed: () => false, getURL: () => "https://example.com/", isLoading: () => true, stop: () => { stopped++; } } },
      };
      const self = Object.assign(Object.create(proto), {
        disposed: false, visibleId: 7, popouts: new Map(),
        win: { isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } },
        focusShell: () => { shellFocused++; },
      });
      const press = (input: Record<string, unknown>) => {
        let prevented = false;
        handleInput.call(self, page, { preventDefault: () => { prevented = true; } },
          { type: "keyDown", meta: false, control: false, alt: false, shift: false, isAutoRepeat: false, ...input });
        return prevented;
      };
      return { press, sent, self, shellFocused: () => shellFocused, stopped: () => stopped };
    }

    test("macOS ⌘Esc is swallowed and forwarded to the shell without stealing focus from the page", () => {
      const h = harness("darwin");
      expect(h.press({ key: "Escape", meta: true })).toBe(true);
      expect(h.sent).toEqual([{ channel: "helm-shell-shortcut", payload: { key: "Escape", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false } }]);
      expect(h.shellFocused()).toBe(0);
      expect(h.stopped()).toBe(0); // not the plain-Escape "stop loading" path
    });

    test("Linux Ctrl+Esc is forwarded the same way", () => {
      const h = harness("linux");
      expect(h.press({ key: "Escape", control: true })).toBe(true);
      expect(h.sent).toEqual([{ channel: "helm-shell-shortcut", payload: { key: "Escape", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false } }]);
      expect(h.shellFocused()).toBe(0);
    });

    test("plain Escape stays with the page (never prevented; only the usual unmodified echo)", () => {
      const h = harness("darwin");
      expect(h.press({ key: "Escape" })).toBe(false);
      expect(h.stopped()).toBe(1);
      expect(h.sent).toEqual([{ channel: "helm-shell-shortcut", payload: { key: "Escape", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false } }]);
      // The shell treats that echo as plain Escape: no scope change.
      const { get } = liveShell({ section: "browser" });
      expect(handleScopeStepUpShortcut(h.sent[0]!.payload as typeof plainEsc, get(), true)).toBe(false);
    });

    test("macOS: bare ⌘ keyDown (non-repeat) and keyUp are mirrored to the shell, never prevented, focus untouched", () => {
      const h = harness("darwin");
      expect(h.press({ key: "Meta", meta: true })).toBe(false);
      expect(h.press({ key: "Meta", meta: true, isAutoRepeat: true })).toBe(false); // auto-repeat: not re-sent
      expect(h.press({ type: "keyUp", key: "Meta", meta: false })).toBe(false);
      expect(h.sent).toEqual([
        { channel: "helm-shell-shortcut", payload: { key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, kind: "keydown" } },
        { channel: "helm-shell-shortcut", payload: { key: "Meta", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, kind: "keyup" } },
      ]);
      expect(h.shellFocused()).toBe(0);
      // Ctrl is not the ⌘1–9 modifier on macOS.
      expect(h.press({ key: "Control", control: true })).toBe(false);
      expect(h.sent).toHaveLength(2);
    });

    test("Linux: bare Ctrl keyDown / keyUp are mirrored the same way; Meta is ignored", () => {
      const h = harness("linux");
      expect(h.press({ key: "Control", control: true })).toBe(false);
      expect(h.press({ key: "Control", control: true, isAutoRepeat: true })).toBe(false);
      expect(h.press({ type: "keyUp", key: "Control", control: false })).toBe(false);
      expect(h.press({ key: "Meta", meta: true })).toBe(false);
      expect(h.sent).toEqual([
        { channel: "helm-shell-shortcut", payload: { key: "Control", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, kind: "keydown" } },
        { channel: "helm-shell-shortcut", payload: { key: "Control", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, kind: "keyup" } },
      ]);
      expect(h.shellFocused()).toBe(0);
    });

    test("a hidden / popped-out tab forwards only releases (a release can only clear the held state)", () => {
      const h = harness("darwin");
      h.self.visibleId = 8;
      h.press({ key: "Meta", meta: true });
      h.press({ type: "keyUp", key: "Meta" });
      expect(h.sent.map((item) => (item.payload as { kind: string }).kind)).toEqual(["keyup"]);
    });

    test("⌘C in a tab (kept by the page, never forwarded): the ⌘ release is forwarded as chorded, then resets", () => {
      const h = harness("darwin");
      h.press({ key: "Meta", meta: true });
      expect(h.press({ key: "c", meta: true })).toBe(false); // the page keeps ⌘C
      h.press({ type: "keyUp", key: "c", meta: true });
      h.press({ type: "keyUp", key: "Meta" });
      expect(h.sent.map((item) => item.payload)).toEqual([
        { key: "Meta", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, kind: "keydown" },
        { key: "Meta", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, kind: "keyup", chorded: true },
      ]);
      // The next clean tap is bare again.
      h.press({ key: "Meta", meta: true });
      h.press({ type: "keyUp", key: "Meta" });
      expect(h.sent[3]!.payload).not.toHaveProperty("chorded");
    });

    test("Linux: Ctrl+A in a tab marks the Ctrl release chorded; a stray key before Ctrl marks the keydown chorded too", () => {
      const h = harness("linux");
      h.press({ key: "a" }); // typing in the page before pressing Ctrl must cancel any armed 1st tap
      h.press({ key: "Control", control: true });
      expect(h.sent.at(-1)!.payload).toMatchObject({ key: "Control", kind: "keydown", chorded: true });
      h.press({ key: "a", control: true });
      h.press({ type: "keyUp", key: "Control" });
      expect(h.sent.at(-1)!.payload).toMatchObject({ key: "Control", kind: "keyup", chorded: true });
    });

    test("macOS: typing in a tab between two bare ⌘ taps marks the 2nd press chorded so it never false-fires double-tap", () => {
      const h = harness("darwin");
      h.press({ key: "Meta", meta: true });
      h.press({ type: "keyUp", key: "Meta" });
      h.press({ key: "x" }); // typed into the page between taps
      h.press({ key: "Meta", meta: true });
      expect(h.sent.at(-1)!.payload).toMatchObject({ key: "Meta", kind: "keydown", chorded: true });
      // And holding Shift while pressing ⌘ marks both press and release chorded.
      h.press({ type: "keyUp", key: "Meta" });
      h.press({ key: "Meta", meta: true, shift: true });
      expect(h.sent.at(-1)!.payload).toMatchObject({ key: "Meta", kind: "keydown", shiftKey: true, chorded: true });
      h.press({ type: "keyUp", key: "Meta" });
      expect(h.sent.at(-1)!.payload).toMatchObject({ key: "Meta", kind: "keyup", chorded: true });
    });

    test("overlay (Find card): ⌘ + another key marks the release chorded too", () => {
      const h = harness("darwin");
      const forward = (proto as unknown as { forwardOverlayShortcut: (this: unknown, event: unknown, input: unknown, host: unknown) => void }).forwardOverlayShortcut;
      const host = { window: h.self.win };
      const type = (input: Record<string, unknown>) =>
        forward.call(h.self, { preventDefault() {} }, { type: "keyDown", meta: false, control: false, alt: false, shift: false, isAutoRepeat: false, ...input }, host);
      type({ key: "Meta", meta: true });
      type({ key: "a", meta: true });
      type({ type: "keyUp", key: "Meta" });
      expect(h.sent.at(-1)!.payload).toMatchObject({ key: "Meta", kind: "keyup", chorded: true });
      type({ key: "Meta", meta: true });
      type({ type: "keyUp", key: "Meta" });
      expect(h.sent.at(-1)!.payload).not.toHaveProperty("chorded");
    });

    test("forwarded ⌘ press / release drive the shell's held state", () => {
      const h = harness("darwin");
      const { get } = liveShell({ section: "browser" });
      h.press({ key: "Meta", meta: true });
      trackNavModifier({ type: "keydown", ...(h.sent[0]!.payload as { key: string; metaKey: boolean; ctrlKey: boolean }) }, get(), true);
      expect(get().navModHeld).toBe(true);
      h.press({ type: "keyUp", key: "Meta" });
      trackNavModifier({ type: "keyup", ...(h.sent[1]!.payload as { key: string; metaKey: boolean; ctrlKey: boolean }) }, get(), true);
      expect(get().navModHeld).toBe(false);
    });
  });
});

/* ------------------------------------------------------------------------ */
/* 4. Global scope navigation re-locks                                       */
/* ------------------------------------------------------------------------ */

describe("global scope: ⌘1–9 targets top-level items and re-locks", () => {
  test("after ⌘Esc, ⌘1 opens Slack and locks onto its 2 tabs once the debounce elapses", () => {
    const { run, get } = liveShell({ section: "browser", activeBrowserTabId: 30 });
    handleScopeStepUpShortcut(cmdEsc, get(), true);
    expect(run("1")).toBe(true);
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_slack", navScope: "global", navScopeLockPending: true });
    clock.advance(SCOPE_LOCK_DEBOUNCE_MS);
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_slack", navScope: "item", navScopeLockPending: false });
    expect(effectiveNavScope(get())).toBe("item");
    // Now locked: ⌘3 does nothing inside 2-tab Slack.
    expect(run("3")).toBe(true);
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_slack" });
  });

  test("stepping out of Browser and pressing its own number re-locks onto Browser", () => {
    const { run, get } = liveShell({ section: "browser", activeBrowserTabId: 31 });
    handleScopeStepUpShortcut(cmdEsc, get(), true);
    expect(effectiveNavScope(get())).toBe("global");
    expect(run("3")).toBe(true); // Browser is the 3rd top-level item
    clock.advance(SCOPE_LOCK_DEBOUNCE_MS);
    expect(get()).toMatchObject({ section: "browser", activeBrowserTabId: 31, navScope: "item" });
    expect(effectiveNavScope(get())).toBe("item");
  });

  test("global targets without 2+ tabs stay global: single-tab app, Board, Agents", () => {
    const { run, get } = liveShell({ section: "board", navScope: "global" });
    expect(run("2")).toBe(true);
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_gmail" });
    expect(effectiveNavScope(get())).toBe("global");
    expect(run("4")).toBe(true);
    expect(get().section).toBe("board");
    expect(run("6")).toBe(true);
    expect(get()).toMatchObject({ section: "agents" });
    expect(effectiveNavScope(get())).toBe("global");
    expect(run("7")).toBe(false);
  });
});

/* ------------------------------------------------------------------------ */
/* 5. Browser tabs in the sidebar                                            */
/* ------------------------------------------------------------------------ */

describe("Arc-style Browser tabs in the sidebar", () => {
  test("nested under Browser: pinned first, new-tab +, close, loading, mute; Web App tabs stay under their app", () => {
    renderState({
      mode: "live", section: "board", webApps: [slackApp],
      browserTabs: [slackMain, docs, tab({ tabId: 31, title: "News", loading: true }), mail],
      browserTabMeta: { 30: { zoomFactor: 1, audible: true, muted: false }, 32: { zoomFactor: 1, audible: false, muted: true } },
    });
    const html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    const browserEntry = html.slice(html.indexOf('data-sidebar-key="section:browser"'), html.indexOf('data-sidebar-key="section:board"'));
    expect(browserEntry).toContain('aria-label="New browser tab"');
    const group = browserEntry.slice(browserEntry.indexOf('aria-label="Browser tabs"'));
    expect(group.indexOf('data-browser-tab="32"')).toBeLessThan(group.indexOf('data-browser-tab="30"'));
    expect(group.indexOf('data-browser-tab="30"')).toBeLessThan(group.indexOf('data-browser-tab="31"'));
    expect(group).not.toContain('data-browser-tab="10"');
    expect(group).toContain('aria-label="Close Docs"');
    expect(group).not.toContain('aria-label="Close Pinned mail"'); // pinned tabs close from the menu
    expect(group).toContain('aria-label="Mute Docs"');
    expect(group).toContain('aria-label="Unmute Pinned mail"');
    expect(group.slice(group.indexOf('data-browser-tab="31"'))).toContain("animate-spin");
    expect(group).toContain("Right-click for tab options");
  });

  test("the active Browser tab carries the highlight; the header highlights only on the start page", () => {
    renderState({ mode: "live", section: "browser", browserTabs: [docs, news], activeBrowserTabId: 31 });
    let html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(html).toMatch(/data-browser-tab="31"[^>]*class="[^"]*bg-active/);
    expect(html.slice(html.indexOf('data-browser-tab="31"'))).toContain('aria-current="page"');
    renderState({ browserTabs: [], activeBrowserTabId: undefined });
    html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(html).not.toContain("data-browser-tabs");
    expect(html.slice(html.indexOf('data-sidebar-key="section:browser"'))).toMatch(/aria-current="page"[^>]*title="Browser/);
  });

  test("BrowserView renders docked HorizontalTabBar when tabs exist; the start page keeps a draggable New tab header with no tab bar", () => {
    renderState({ mode: "live", section: "browser", browserTabs: [docs, news], activeBrowserTabId: 30 });
    let html = renderToStaticMarkup(<BrowserView />);
    expect(html).toContain('data-horizontal-tab-bar="section:browser"');
    expect(html).toContain('data-docked="true"');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="Browser tabs"');
    expect(html).not.toContain("data-dock-button");
    expect(html).toContain('data-browser-chrome="true"');
    renderState({ browserTabs: [], activeBrowserTabId: undefined });
    html = renderToStaticMarkup(<BrowserView />);
    expect(html).not.toContain("data-horizontal-tab-bar");
    expect(html).toMatch(/<header data-drag-region="true" data-browser-chrome="empty" class="[^"]*h-\[52px\][^"]*var\(--wc-pad,0px\)/);
    expect(html).toContain('aria-label="New tab"');
    expect(html).toContain('aria-label="Open URL"');
  });

  test("right-click menu entries follow sidebar order and run on the right tab", async () => {
    const calls: string[] = [];
    liveShell({
      browserTabs: [docs, news, mail],
      closeBrowserTab: (async (tabId: number) => { calls.push(`close:${tabId}`); }) as HelmState["closeBrowserTab"],
      updateBrowserTab: (async (input: { tabId: number; pinned?: boolean }) => { calls.push(`pin:${input.tabId}:${input.pinned}`); return docs; }) as HelmState["updateBrowserTab"],
    });
    const labels = (entries: ReturnType<typeof browserTabMenuEntries>) =>
      entries.flatMap((entry) => (entry.type === "item" ? [`${entry.label}${entry.enabled ? "" : " (off)"}`] : []));
    // Sidebar order is [mail (pinned), docs, news]: docs has a regular tab to its right, news does not.
    expect(labels(browserTabMenuEntries(docs))).toContain("Close tabs to the right");
    expect(labels(browserTabMenuEntries(news))).toContain("Close tabs to the right (off)");
    runBrowserTabMenuAction("close", news);
    runBrowserTabMenuAction("pin", docs);
    await Promise.resolve();
    expect(calls).toEqual(["close:31", "pin:30:true"]);
  });
});

/* ------------------------------------------------------------------------ */
/* 6. Debounced lock + ⌘ / Ctrl held                                         */
/* ------------------------------------------------------------------------ */

describe("⌘ / Ctrl held state", () => {
  test("modifier tracking: press, release, re-sync from any event's flag; platform-specific key", () => {
    const meta = (type: string, key: string, metaKey: boolean) => ({ type, key, metaKey, ctrlKey: false });
    expect(navModifierHeldAfter(meta("keydown", "Meta", true), true)).toBe(true);
    expect(navModifierHeldAfter(meta("keyup", "Meta", false), true)).toBe(false);
    expect(navModifierHeldAfter(meta("keyup", "4", true), true)).toBe(true);
    expect(navModifierHeldAfter(meta("keydown", "a", false), true)).toBe(false); // missed keyup: re-synced
    expect(navModifierHeldAfter({ type: "keydown", key: "Control", metaKey: false, ctrlKey: true }, true)).toBe(false);
    expect(navModifierHeldAfter({ type: "keydown", key: "Control", metaKey: false, ctrlKey: true }, false)).toBe(true);
    expect(navModifierHeldAfter({ type: "keyup", key: "Control", metaKey: false, ctrlKey: true }, false)).toBe(false);
    expect(navModifierHeldAfter({ type: "keydown", key: "Meta", metaKey: true, ctrlKey: false }, false)).toBe(false);
  });

  test("store: in-memory flag, default false; a ⌘-shortcut keydown also counts as held", () => {
    const { get } = liveShell({ section: "board" });
    expect(get().navModHeld).toBe(false);
    expect(trackNavModifier({ type: "keydown", key: "Meta", metaKey: true, ctrlKey: false }, get(), true)).toBe(true);
    expect(get().navModHeld).toBe(true);
    cmdUp();
    expect(get().navModHeld).toBe(false);
    expect(trackNavModifier({ type: "keydown", key: "5", metaKey: true, ctrlKey: false }, get(), true)).toBe(false);
    expect(get().navModHeld).toBe(true);
  });

  test("shell blur releases ⌘ unless focus just moved into the native tab on screen", () => {
    const native = {} as DesktopBrowserApi;
    expect(shellBlurKeepsNavModifier({ nativeBrowser: undefined, section: "browser", overlayModalCount: 0 })).toBe(false);
    expect(shellBlurKeepsNavModifier({ nativeBrowser: native, section: "board", overlayModalCount: 0 })).toBe(false);
    expect(shellBlurKeepsNavModifier({ nativeBrowser: native, section: "app", overlayModalCount: 1 })).toBe(false);
    expect(shellBlurKeepsNavModifier({ nativeBrowser: native, section: "app", overlayModalCount: 0 })).toBe(true);
  });
});

describe("NavScopeLockScheduler", () => {
  function scheduler() {
    const timers = fakeClock();
    let commits = 0;
    const lock = new NavScopeLockScheduler({ commit: () => { commits++; }, ...timers });
    return { lock, timers, commits: () => commits };
  }

  test("released: commits SCOPE_LOCK_DEBOUNCE_MS after the request", () => {
    const { lock, timers, commits } = scheduler();
    lock.request(false);
    timers.advance(649);
    expect(commits()).toBe(0);
    timers.advance(1);
    expect(commits()).toBe(1);
    expect(lock.isPending).toBe(false);
  });

  test("held: no timer at all until release; re-press pauses the countdown", () => {
    const { lock, timers, commits } = scheduler();
    lock.request(true);
    expect(lock.isCountingDown).toBe(false);
    timers.advance(5000);
    expect(commits()).toBe(0);
    lock.setModHeld(false);
    timers.advance(400);
    lock.setModHeld(true); // pressed ⌘ again before the debounce
    timers.advance(5000);
    expect(commits()).toBe(0);
    lock.setModHeld(false);
    timers.advance(SCOPE_LOCK_DEBOUNCE_MS);
    expect(commits()).toBe(1);
  });

  test("a new request restarts the debounce; cancel drops it", () => {
    const { lock, timers, commits } = scheduler();
    lock.request(false);
    timers.advance(500);
    lock.request(false);
    timers.advance(500);
    expect(commits()).toBe(0);
    lock.cancel();
    timers.advance(5000);
    expect(commits()).toBe(0);
    expect(timers.size()).toBe(0);
  });
});

describe("debounced ⌘1–9 lock", () => {
  // Slack (1, 2 tabs), Gmail (2), Board (3), Browser (4, 3 tabs), Apps (5).
  const order = ["app:app_slack", "app:app_gmail", "section:board", "section:browser", "section:apps"] as const;
  const shell = (patch: Partial<HelmState> = {}) => liveShell({ section: "board", navScope: "global", sidebarOrder: [...order], ...patch });

  test("holding ⌘ and tapping 1 → 2 → 3 → 4 → 5 zips past the multi-tab Slack and Browser to Apps", () => {
    const { run, get } = shell();
    cmdDown();
    for (const key of ["1", "2", "3", "4"]) {
      expect(run(key)).toBe(true);
      clock.advance(300);
      expect(effectiveNavScope(get())).toBe("global");
    }
    expect(get()).toMatchObject({ section: "browser", navScope: "global", navScopeLockPending: true });
    expect(navScopeDisplay(get())).toBe("global"); // pending: top-level keycaps, not the stepped-up frame
    expect(run("5")).toBe(true);
    expect(get()).toMatchObject({ section: "apps", navScope: "global", navScopeLockPending: false });
    cmdUp();
    clock.advance(SCOPE_LOCK_DEBOUNCE_MS * 3);
    expect(get()).toMatchObject({ section: "apps", navScope: "global" });
  });

  test("holding ⌘ on Browser for 2000ms does not lock; it locks 650ms after ⌘ is released", () => {
    const { run, get } = shell();
    cmdDown();
    run("4");
    clock.advance(2000);
    expect(get()).toMatchObject({ section: "browser", navScope: "global", navScopeLockPending: true });
    cmdUp();
    clock.advance(SCOPE_LOCK_DEBOUNCE_MS - 1);
    expect(effectiveNavScope(get())).toBe("global");
    clock.advance(1);
    expect(get()).toMatchObject({ section: "browser", navScope: "item", navScopeLockPending: false });
    expect(effectiveNavScope(get())).toBe("item");
  });

  test("tap ⌘4, release, ⌘5 250ms later (within the debounce): still global, lands on Apps", () => {
    const { run, get } = shell();
    cmdDown();
    run("4");
    cmdUp();
    clock.advance(250);
    cmdDown();
    expect(run("5")).toBe(true);
    cmdUp();
    expect(get()).toMatchObject({ section: "apps", navScope: "global" });
    clock.advance(SCOPE_LOCK_DEBOUNCE_MS);
    expect(get()).toMatchObject({ section: "apps", navScope: "global" });
  });

  test("tap ⌘4, release, wait 650ms: locked onto the Browser's tabs, so ⌘2 picks its 2nd tab", () => {
    const { run, get, activated } = shell({ activeBrowserTabId: 30 });
    cmdDown();
    run("4");
    cmdUp();
    clock.advance(SCOPE_LOCK_DEBOUNCE_MS);
    expect(effectiveNavScope(get())).toBe("item");
    cmdDown();
    expect(run("2")).toBe(true);
    // Browser tabs in sidebar order: Pinned mail (32), Docs (30), News (31).
    expect(get()).toMatchObject({ section: "browser", activeBrowserTabId: 30, navScope: "item" });
    expect(activated).toEqual([30]);
  });

  test("clicking a multi-tab item in the sidebar locks immediately and cancels any pending lock", () => {
    const { run, get } = shell();
    run("4");
    expect(get().navScopeLockPending).toBe(true);
    get().openWebApp("app_slack"); // pointer click on the Slack row
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_slack", navScope: "item", navScopeLockPending: false });
    expect(clock.size()).toBe(0);
    get().openBrowser(31); // click a Browser tab row
    expect(get()).toMatchObject({ section: "browser", navScope: "item", navScopeLockPending: false });
  });

  test("⌘Esc cancels a pending lock and stays global", () => {
    const { run, get } = shell();
    run("4");
    expect(handleScopeStepUpShortcut(cmdEsc, get(), true)).toBe(true);
    expect(get()).toMatchObject({ navScope: "global", navScopeLockPending: false });
    expect(clock.size()).toBe(0);
    clock.advance(SCOPE_LOCK_DEBOUNCE_MS * 2);
    expect(get().navScope).toBe("global");
    expect(navScopeDisplay(get())).toBe("stepped-up");
  });

  test("a pending lock never fires after moving to a section without tabs by other means", () => {
    const { run, get } = shell();
    run("4");
    get().navigate("board");
    clock.advance(SCOPE_LOCK_DEBOUNCE_MS);
    expect(get()).toMatchObject({ section: "board", navScope: "global", navScopeLockPending: false });
  });
});

/* ------------------------------------------------------------------------ */
/* 7. Visual scope attributes & keycaps                                      */
/* ------------------------------------------------------------------------ */

describe("visual scope highlighting", () => {
  const badges = (html: string) => [...html.matchAll(/data-scope-badge="(\d)"/g)].map((match) => match[1]);
  const keycaps = (html: string) => [...html.matchAll(/data-scope-keycap="([^"]+)"/g)].map((match) => match[1]);
  const slackOf = (html: string) => html.slice(html.indexOf('data-app-id="app_slack"'), html.indexOf('data-app-id="app_gmail"'));
  const browserOf = (html: string) => html.slice(html.indexOf('data-sidebar-key="section:browser"'), html.indexOf('data-sidebar-key="section:board"'));
  const unreadSlack = { appUnread: { app_slack: 7 } };

  test("keycap text: ⌘N on macOS, Ctrl+N elsewhere, nothing past 9", () => {
    expect(shortcutKeycap(0, "⌘")).toBe("⌘1");
    expect(shortcutKeycap(8, "⌘")).toBe("⌘9");
    expect(shortcutKeycap(3, "Ctrl")).toBe("Ctrl+4");
    expect(shortcutKeycap(9, "⌘")).toBeUndefined();
  });

  test("⌘ not held: zero keycaps in item, global and stepped-up states; counts stay visible", () => {
    // item
    liveShell({ section: "app", activeAppId: "app_slack", activeAppTabs: { app_slack: 11 }, ...unreadSlack });
    let html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(navScopeDisplay(useHelmStore.getState())).toBe("item");
    expect(badges(html)).toEqual([]);
    expect(html).toContain('data-browser-tab-count'); // Browser's "3"
    // global
    liveShell({ section: "board", ...unreadSlack });
    html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(badges(html)).toEqual([]);
    expect(slackOf(html)).toContain('aria-label="7 unread notifications"');
    expect(browserOf(html)).toContain('aria-label="3 open browser tabs"');
    expect(renderToStaticMarkup(<AgentsNav onCreate={() => {}} />)).not.toContain("data-scope-badge");
    // stepped-up
    const { get } = liveShell({ section: "browser", activeBrowserTabId: 30 });
    handleScopeStepUpShortcut(cmdEsc, get(), true);
    Object.assign(serverState, { navScope: "global" });
    expect(navScopeDisplay(get())).toBe("stepped-up");
    html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(badges(html)).toEqual([]);
    expect(browserOf(html)).toContain("data-browser-tab-count");
  });

  test("⌘ held, item scope (2-tab Slack): ⌘1, ⌘2 on its tabs replace the unread badge; workspace edge lit", () => {
    liveShell({ section: "app", activeAppId: "app_slack", activeAppTabs: { app_slack: 11 }, navModHeld: true, ...unreadSlack });
    const html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(html).toContain('data-nav-scope="item"');
    const slack = slackOf(html);
    expect(slack).toMatch(/data-scope-locked="true"[^>]*class="[^"]*ring-1 /);
    expect(badges(slack)).toEqual(["1", "2"]);
    expect(keycaps(slack)).toEqual([`${modKey === "⌘" ? "⌘" : `${modKey}+`}1`, `${modKey === "⌘" ? "⌘" : `${modKey}+`}2`]);
    expect(slack).not.toContain("unread notifications"); // ⌘1 took the unread badge's place
    expect(slack).toContain(`switches tabs here · double-tap ${modKey} to toggle global sidebar`);
    expect(badges(html)).toEqual(["1", "2"]); // nothing else numbered
    expect(browserOf(html)).toContain("data-browser-tab-count"); // not a keycap row: count stays
    expect(renderToStaticMarkup(<AgentsNav onCreate={() => {}} />)).not.toContain("data-scope-badge");
    // Hover-only + / × step aside while ⌘ is held.
    expect(slack).toMatch(/class="icon-btn size-5 pointer-events-none opacity-0"[^>]*aria-label="New tab in Slack"/);
    const view = renderToStaticMarkup(<BrowserView />);
    expect(view).toContain('data-nav-scope="item"');
    expect(view).toMatch(/data-webapp-chrome="app_slack" class="[^"]*shadow-\[inset_0_1px_0_color-mix/);
  });

  test("⌘ held, item scope (3-tab Browser): keycaps 1–3 on the Browser tabs in sidebar order; close buttons step aside", () => {
    liveShell({ section: "browser", activeBrowserTabId: 30, navModHeld: true });
    const html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    const browser = browserOf(html);
    expect(browser).toContain('data-scope-locked="true"');
    expect(badges(browser)).toEqual(["1", "2", "3"]);
    expect(browser.indexOf('data-scope-badge="1"')).toBeGreaterThan(browser.indexOf('data-browser-tab="32"'));
    expect(browser).toMatch(/class="icon-btn absolute right-1 size-5 pointer-events-none opacity-0"[^>]*aria-label="Close Docs"/);
    expect(renderToStaticMarkup(<BrowserView />)).toMatch(/data-browser-chrome="true" class="[^"]*shadow-\[inset_0_1px_0_color-mix/);
  });

  test("⌘ held, global scope: crisp keycaps on top-level items and agents replace their counts", () => {
    liveShell({ section: "board", navModHeld: true, ...unreadSlack });
    const html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(html).toContain('data-nav-scope="global"');
    expect(html).not.toContain("data-scope-locked");
    expect(badges(html)).toEqual(["1", "2", "3", "4", "5"]);
    // Swapped, never side by side: no "7 ⌘1", "3 ⌘3".
    expect(slackOf(html)).not.toContain("unread notifications");
    expect(browserOf(html)).not.toContain("data-browser-tab-count");
    expect(badges(browserOf(html))).toEqual(["3"]);
    const agents = renderToStaticMarkup(<AgentsNav onCreate={() => {}} />);
    expect(badges(agents)).toEqual(["6"]);
    // Agent tooltips continue the top-level order (the Workspace group has 5 items here, so the first agent is 6).
    expect(agents).toMatch(/title="[^"]*  (⌘|Ctrl)6(?:\n|")/);
    const frame = renderToStaticMarkup(<NavScopeFrame><span /></NavScopeFrame>);
    expect(frame).toContain('data-nav-scope="global"');
    expect(frame).not.toContain("data-nav-stepped-up");
    expect(frame).not.toContain("ring-1");
  });

  test("⌘ held during a pending lock (zipping through Browser): top-level keycaps, quiet frame", () => {
    const { run, get } = liveShell({ section: "board", navScope: "global" });
    cmdDown();
    run("3"); // Browser, 3 tabs
    Object.assign(serverState, { section: get().section, navScope: get().navScope, navScopeLockPending: get().navScopeLockPending, navModHeld: get().navModHeld });
    const html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(html).not.toContain("data-scope-locked");
    expect(badges(html)).toEqual(["1", "2", "3", "4", "5"]);
    expect(renderToStaticMarkup(<NavScopeFrame><span /></NavScopeFrame>)).not.toContain("data-nav-stepped-up");
  });

  test("stepped up from a multi-tab item: the whole top-level sidebar lights up; keycaps while ⌘ is held", () => {
    const { get } = liveShell({ section: "browser", activeBrowserTabId: 30, navModHeld: true });
    handleScopeStepUpShortcut(cmdEsc, get(), true);
    Object.assign(serverState, { navScope: "global" });
    const frame = renderToStaticMarkup(<NavScopeFrame><span /></NavScopeFrame>);
    expect(frame).toContain('data-nav-scope="global" data-nav-stepped-up="true"');
    expect(frame).toContain("ring-1 ring-inset ring-[color-mix(in_srgb,var(--c-fg)_16%,transparent)]");
    const html = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    expect(html).not.toContain("data-scope-locked");
    expect(badges(html)).toEqual(["1", "2", "3", "4", "5"]);
    const view = renderToStaticMarkup(<BrowserView />);
    expect(view).toContain('data-nav-scope="global"');
    expect(view).not.toContain("shadow-[inset_0_1px_0");
  });

  test("all top-level sidebar rows align trailing ⌘1…⌘9 badges cleanly on one right edge", () => {
    liveShell({ section: "board", navScope: "global", navModHeld: true });
    Object.assign(serverState, { section: "board", navScope: "global", navModHeld: true });
    const primary = renderToStaticMarkup(<PrimaryNav boardWaiting={false} />);
    const agents = renderToStaticMarkup(<AgentsNav />);
    // No permanent `pr-7` gutter pushing Workspace rows' ⌘1–⌘5 left of Chat's ⌘6.
    expect(primary).not.toMatch(/\bpr-7\b/);
    expect(agents).not.toMatch(/\bpr-7\b/);
    expect(badges(primary)).toEqual(["1", "2", "3", "4", "5"]);
    expect(badges(agents)).toEqual(["6"]);
  });
});

/* ------------------------------------------------------------------------ */
/* 8. Double-tap ⌘ / Ctrl steps up to global                                 */
/* ------------------------------------------------------------------------ */

describe("NavModifierDoubleTap", () => {
  function detector() {
    let now = 0;
    const tap = new NavModifierDoubleTap({ now: () => now });
    const key = (type: "keydown" | "keyup", key: string, extra: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean }> = {}) =>
      tap.handle({ type, key, metaKey: type === "keydown" && key === "Meta", ctrlKey: false, altKey: false, shiftKey: false, repeat: false, ...extra }, true);
    return {
      tap,
      down: (extra = {}) => key("keydown", "Meta", extra),
      up: () => key("keyup", "Meta"),
      other: (k: string) => key("keydown", k, { metaKey: true }),
      wait: (ms: number) => { now += ms; },
    };
  }

  test("tap then press within NAV_DOUBLE_TAP_MS fires on the 2nd keydown (not the keyup)", () => {
    const d = detector();
    expect(d.down()).toBe(false);
    d.wait(80);
    expect(d.up()).toBe(false);
    expect(d.tap.isArmed).toBe(true);
    d.wait(NAV_DOUBLE_TAP_MS);
    expect(d.down()).toBe(true);
    expect(d.up()).toBe(false);
  });

  test("outside the window it does not fire (the late press starts a fresh tap)", () => {
    const d = detector();
    d.down(); d.up();
    d.wait(NAV_DOUBLE_TAP_MS + 1);
    expect(d.down()).toBe(false);
    d.up();
    d.wait(100);
    expect(d.down()).toBe(true);
  });

  test("auto-repeat presses are ignored and never fire or corrupt the hold", () => {
    const d = detector();
    d.down();
    expect(d.down({ repeat: true })).toBe(false);
    d.up();
    d.wait(50);
    expect(d.down({ repeat: true })).toBe(false); // a stray repeat doesn't consume the armed tap
    expect(d.down()).toBe(true);
  });

  test("⌘C → ⌘V (and ⌘1 → ⌘2) never fires", () => {
    const d = detector();
    d.down(); d.other("c"); d.up();
    expect(d.tap.isArmed).toBe(false);
    d.wait(50);
    expect(d.down()).toBe(false);
    d.other("v"); d.up();
    d.down(); d.other("1"); d.up();
    expect(d.down()).toBe(false);
  });

  test("a key pressed between the taps breaks the sequence", () => {
    const d = detector();
    d.down(); d.up();
    d.tap.handle({ type: "keydown", key: "a", metaKey: false, ctrlKey: false }, true);
    expect(d.down()).toBe(false);
  });

  test("⌘-click / pointer down (markChorded) and blur (cancel) break it", () => {
    const d = detector();
    d.down(); d.tap.markChorded(); d.up();
    expect(d.down()).toBe(false);
    d.up();
    d.tap.cancel(); // blur after a clean tap
    expect(d.down()).toBe(false);
    d.up();
    d.tap.markChorded(); // click between the taps
    expect(d.down()).toBe(false);
  });

  test("⌘ pressed with Shift / Alt / Ctrl is not a bare tap", () => {
    const d = detector();
    d.down({ shiftKey: true }); d.up();
    expect(d.down()).toBe(false);
    d.up();
    expect(d.down({ altKey: true })).toBe(false);
    d.up();
    expect(d.down({ ctrlKey: true })).toBe(false);
  });

  test("a 3rd tap does not chain: tap-tap fires once, the 3rd starts over", () => {
    const d = detector();
    d.down(); d.up();
    expect(d.down()).toBe(true);
    d.up();
    expect(d.tap.isArmed).toBe(false);
    expect(d.down()).toBe(false);
    d.up();
    expect(d.down()).toBe(true);
  });

  test("Ctrl on Linux / Windows; Meta is not the modifier there", () => {
    const tap = new NavModifierDoubleTap({ now: () => 0 });
    const ctrl = (type: string) => tap.handle({ type, key: "Control", metaKey: false, ctrlKey: type === "keydown" }, false);
    ctrl("keydown"); ctrl("keyup");
    expect(ctrl("keydown")).toBe(true);
    const tap2 = new NavModifierDoubleTap({ now: () => 0 });
    const meta = (type: string) => tap2.handle({ type, key: "Meta", metaKey: type === "keydown", ctrlKey: false }, false);
    meta("keydown"); meta("keyup");
    expect(meta("keydown")).toBe(false);
  });
});

describe("double-tap ⌘ in the shell", () => {
  /** Bare ⌘ tap (down + up) as the shell sees it. */
  const tapCmd = () => { cmdDown(); tapNow += 60; cmdUp(); tapNow += 120; };

  test("locked Browser: tap ⌘, press-and-hold ⌘ → global + stepped-up with keycaps shown; ⌘1 jumps to Slack", () => {
    const { run, get } = liveShell({ section: "browser", activeBrowserTabId: 30 });
    expect(effectiveNavScope(get())).toBe("item");
    tapCmd();
    expect(get().navScope).toBe("item");
    cmdDown(); // 2nd press: fires immediately, ⌘ still held
    expect(get().navScope).toBe("global");
    expect(effectiveNavScope(get())).toBe("global");
    expect(navScopeDisplay(get())).toBe("stepped-up");
    expect(get().navModHeld).toBe(true);
    trackNavModifier({ type: "keydown", key: "1", metaKey: true, ctrlKey: false }, get(), true);
    expect(run("1")).toBe(true);
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_slack" });
  });

  test("locked Slack (2 tabs): double-tap steps up; a slow second tap does not", () => {
    const { get } = liveShell({ section: "app", activeAppId: "app_slack" });
    expect(effectiveNavScope(get())).toBe("item");
    tapCmd();
    tapNow += NAV_DOUBLE_TAP_MS;
    cmdDown();
    expect(get().navScope).toBe("item");
    cmdUp();
    tapNow += 100;
    cmdDown();
    expect(get().navScope).toBe("global");
    expect(navScopeDisplay(get())).toBe("stepped-up");
  });

  test("a ⌘1 jump's pending lock is cancelled by double-tap ⌘ and stays global", () => {
    const order = ["app:app_slack", "app:app_gmail", "section:board", "section:browser", "section:apps"] as const;
    const { run, get } = liveShell({ section: "board", navScope: "global", sidebarOrder: [...order] });
    cmdDown();
    trackNavModifier({ type: "keydown", key: "4", metaKey: true, ctrlKey: false }, get(), true);
    expect(run("4")).toBe(true);
    cmdUp(); // chorded with 4: not a bare tap
    expect(get()).toMatchObject({ section: "browser", navScopeLockPending: true });
    tapNow += 100;
    tapCmd();
    cmdDown();
    expect(get()).toMatchObject({ section: "browser", navScope: "global", navScopeLockPending: false });
    expect(clock.size()).toBe(0);
    cmdUp();
    clock.advance(SCOPE_LOCK_DEBOUNCE_MS * 2);
    expect(get().navScope).toBe("global");
    expect(navScopeDisplay(get())).toBe("stepped-up");
  });

  test("not live: double-tap does nothing", () => {
    const { get } = liveShell({ section: "browser", activeBrowserTabId: 30, mode: "connecting" as HelmState["mode"] });
    tapCmd();
    cmdDown();
    expect(get().navScope).toBe("item");
  });

  test("double-tap ⌘ toggles out to global, and a second double-tap ⌘ toggles back into item scope", () => {
    const { run, get } = liveShell({ section: "browser", activeBrowserTabId: 30 });
    expect(effectiveNavScope(get())).toBe("item");
    // 1st double-tap: step OUT to global sidebar
    tapCmd();
    cmdDown();
    expect(get().navScope).toBe("global");
    expect(effectiveNavScope(get())).toBe("global");
    expect(navScopeDisplay(get())).toBe("stepped-up");
    cmdUp();
    tapNow += 200;
    // 2nd double-tap: toggle BACK IN to Browser's tabs
    tapCmd();
    cmdDown();
    expect(get().navScope).toBe("item");
    expect(effectiveNavScope(get())).toBe("item");
    expect(navScopeDisplay(get())).toBe("item");
    expect(get().navModHeld).toBe(true);
    // ⌘1 now targets Browser's 1st tab again (pinned mail = 32), not global item #1 (Slack)
    trackNavModifier({ type: "keydown", key: "1", metaKey: true, ctrlKey: false }, get(), true);
    expect(run("1")).toBe(true);
    expect(get()).toMatchObject({ section: "browser", activeBrowserTabId: 32 });
  });

  test("⌘Esc still steps up and resets a half-done double-tap", () => {
    const { get } = liveShell({ section: "browser", activeBrowserTabId: 30 });
    tapCmd();
    expect(navDoubleTap.isArmed).toBe(true);
    expect(handleScopeStepUpShortcut(cmdEsc, get(), true)).toBe(true);
    expect(navDoubleTap.isArmed).toBe(false);
    expect(get().navScope).toBe("global");
  });
});

/* ------------------------------------------------------------------------ */
/* Chat: ⌘1–9 follows the horizontal ChatTabBar order (open working tabs)   */
/* ------------------------------------------------------------------------ */

describe("Chat scope", () => {
  const chatThread = (title: string, overrides: Partial<Thread> = {}): Thread => ({
    id: newId("thread") as Thread["id"], roleId: orchestrator.id, title, kind: "side_chat", status: "active", autoArchiveOnTaskLand: false,
    unreadCount: 0, createdAt: "2026-12-08T09:00:00.000Z", updatedAt: "2026-12-08T09:00:00.000Z", ...overrides,
  });
  const main = chatThread("Main", { kind: "role_main", updatedAt: "2026-12-08T12:00:00.000Z" });
  // Recency order (used when seeding): main (12:00), recent (11:00), unread (10:00), older (09:30).
  const unread = chatThread("Unread question", { unreadCount: 2, updatedAt: "2026-12-08T10:00:00.000Z" });
  const recent = chatThread("Recent read", { updatedAt: "2026-12-08T11:00:00.000Z" });
  const older = chatThread("Older read", { updatedAt: "2026-12-08T09:30:00.000Z" });
  const threads = [main, older, recent, unread];
  const badges = (html: string) => [...html.matchAll(/data-scope-badge="(\d)"/g)].map((match) => match[1]);
  const chatGroup = (html: string) => html.slice(html.indexOf('data-sidebar-key="section:agents"'), html.indexOf("Projects"));

  test("locks with ≥ 2 open horizontal tabs; stays global with only 1", () => {
    const base = { browserTabs: [], navScope: "item" as const, section: "agents" };
    expect(effectiveNavScope({ ...base, threads })).toBe("item");
    expect(lockedScopeItem({ ...base, threads })).toEqual({ kind: "chat", tabs: [main, recent, unread, older] });
    expect(effectiveNavScope({ ...base, threads: [main] })).toBe("global");
    expect(effectiveNavScope(base)).toBe("global");
    expect(navScopeDisplay({ ...base, threads: [main], navScope: "global" })).toBe("global");
    expect(navScopeDisplay({ ...base, threads, navScope: "global" })).toBe("stepped-up");
    // 1 open thread + blank New chat draft = 2 tabs → lockable!
    expect(effectiveNavScope({ ...base, threads: [main], openChatTabs: [main.id], chatDraft: true })).toBe("item");
  });

  test("store: opening Chat or a nested chat locks right away", () => {
    const { get } = liveShell({ section: "board", navScope: "global", threads });
    get().openChat();
    expect(get()).toMatchObject({ section: "agents", navScope: "item", navScopeLockPending: false });
    expect(effectiveNavScope(get())).toBe("item");
    get().navigate("board");
    get().openThread(recent.id);
    expect(get()).toMatchObject({ section: "agents", threadId: recent.id, navScope: "item" });
    get().navigate("memory");
    get().navigate("agents");
    expect(get().navScope).toBe("item");
  });

  test("locked: ⌘1–9 strictly follows horizontal ChatTabBar order even when Main is the 2nd tab, and shifts cleanly on close", () => {
    // Repro: side chat opened first (Tab 1), Main opened second (Tab 2), older third (Tab 3).
    const { run, get } = liveShell({
      section: "agents",
      threadId: main.id,
      openChatTabs: [recent.id, main.id, older.id],
      navScope: "item",
      threads,
    });
    expect(resolveScopedNumber("1", get())).toEqual({ kind: "thread", thread: recent });
    expect(resolveScopedNumber("2", get())).toEqual({ kind: "thread", thread: main });
    expect(resolveScopedNumber("3", get())).toEqual({ kind: "thread", thread: older });
    expect(resolveScopedNumber("4", get())).toBe("noop");

    expect(run("1")).toBe(true);
    expect(get()).toMatchObject({ section: "agents", threadId: recent.id });
    expect(run("2")).toBe(true);
    expect(get().threadId).toBe(main.id);
    expect(run("3")).toBe(true);
    expect(get().threadId).toBe(older.id);
    expect(run("4")).toBe(true); // strict no-op, never falls through to global item #4
    expect(get()).toMatchObject({ section: "agents", threadId: older.id });

    // Closing Tab 1 (`recent`) shifts Main into Tab 1 (⌘1) and `older` into Tab 2 (⌘2).
    get().closeChatTab(recent.id);
    expect(resolveScopedNumber("1", get())).toEqual({ kind: "thread", thread: main });
    expect(resolveScopedNumber("2", get())).toEqual({ kind: "thread", thread: older });
    expect(run("1")).toBe(true);
    expect(get().threadId).toBe(main.id);

    // Closing Main leaves only 1 tab (`older`), unlocking to global so the user isn't trapped.
    get().closeChatTab(main.id);
    expect(effectiveNavScope(get())).toBe("global");
  });

  test("locked with New chat draft tab open: draft gets the trailing ⌘N slot", () => {
    const { run, get } = liveShell({
      section: "agents",
      openChatTabs: [recent.id, older.id],
      chatDraft: true,
      navScope: "item",
      threads: [recent, older],
    });
    expect(resolveScopedNumber("1", get())).toEqual({ kind: "thread", thread: recent });
    expect(resolveScopedNumber("2", get())).toEqual({ kind: "thread", thread: older });
    expect(resolveScopedNumber("3", get())).toEqual({ kind: "draft" });
    expect(resolveScopedNumber("4", get())).toBe("noop");
    expect(run("1")).toBe(true);
    expect(get()).toMatchObject({ threadId: recent.id, chatDraft: false });
    get().startNewChat();
    expect(get().chatDraft).toBe(true);
    expect(run("2")).toBe(true);
    expect(get()).toMatchObject({ threadId: older.id, chatDraft: false });
  });

  test("global ⌘N onto Chat: pending while ⌘ is held (zips past), locks 650ms after release", () => {
    const { run, get } = liveShell({ section: "board", navScope: "global", threads });
    cmdDown();
    expect(run("6")).toBe(true); // Slack, Gmail, Browser, Board, Automations, then Chat
    expect(get()).toMatchObject({ section: "agents", navScope: "global", navScopeLockPending: true });
    expect(effectiveNavScope(get())).toBe("global");
    clock.advance(2_000);
    expect(get().navScopeLockPending).toBe(true); // ⌘ still held: never locks
    expect(run("1")).toBe(true); // zips on to Slack
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_slack" });
    expect(run("6")).toBe(true);
    cmdUp();
    clock.advance(SCOPE_LOCK_DEBOUNCE_MS - 1);
    expect(get().navScope).toBe("global");
    clock.advance(1);
    expect(get()).toMatchObject({ section: "agents", navScope: "item", navScopeLockPending: false });
    expect(effectiveNavScope(get())).toBe("item");
    // Seeded tab order starts with active main, then newest-first: [main, recent, unread, older].
    expect(run("2")).toBe(true);
    expect(get().threadId).toBe(recent.id);
  });

  test("global ⌘N onto a Chat with only 1 thread never traps", () => {
    const { run, get } = liveShell({ section: "board", navScope: "global", threads: [main] });
    expect(run("6")).toBe(true);
    clock.advance(SCOPE_LOCK_DEBOUNCE_MS);
    expect(effectiveNavScope(get())).toBe("global");
    expect(run("4")).toBe(true);
    expect(get().section).toBe("board");
  });

  test("double-tap ⌘ toggles out and back into locked Chat; ⌘Esc steps up", () => {
    const { run, get } = liveShell({ section: "agents", threadId: main.id, openChatTabs: [recent.id, main.id], navScope: "item", threads });
    // 1st double-tap: step OUT to global
    cmdDown(); cmdUp();
    tapNow += 100;
    cmdDown();
    expect(effectiveNavScope(get())).toBe("global");
    expect(navScopeDisplay(get())).toBe("stepped-up");
    cmdUp();
    tapNow += 200;
    // 2nd double-tap: toggle BACK IN to Chat tabs
    cmdDown(); cmdUp();
    tapNow += 100;
    cmdDown();
    expect(effectiveNavScope(get())).toBe("item");
    expect(navScopeDisplay(get())).toBe("item");
    expect(run("1")).toBe(true);
    expect(get()).toMatchObject({ section: "agents", threadId: recent.id });
    cmdUp();

    expect(handleScopeStepUpShortcut(cmdEsc, get(), true)).toBe(true);
    expect(effectiveNavScope(get())).toBe("global");
    expect(navScopeDisplay(get())).toBe("stepped-up");
  });

  test("AgentsNav: locked ring & badges mirror exact horizontal tab indices (even when Main is Tab 2 or closed)", () => {
    // Horizontal tabs: [recent (⌘1), main (⌘2), unread (⌘3)] — older is not open so gets no badge.
    liveShell({ section: "agents", threadId: main.id, openChatTabs: [recent.id, main.id, unread.id], navScope: "item", navModHeld: true, threads });
    const html = renderToStaticMarkup(<AgentsNav />);
    const group = chatGroup(html);
    expect(group).toMatch(/data-scope-locked="true"[^>]*class="[^"]*ring-1 /);
    // Chat header row carries Main's horizontal tab index (⌘2); sidebar rows carry their exact horizontal indices.
    expect(badges(group)).toEqual(["2", "3", "1"]);
    expect(group.indexOf('data-scope-badge="3"')).toBeGreaterThan(group.indexOf(`data-sidebar-chat="${unread.id}"`));
    expect(group.indexOf('data-scope-badge="1"')).toBeGreaterThan(group.indexOf(`data-sidebar-chat="${recent.id}"`));
    expect(group).not.toContain('aria-label="Unread"'); // the keycap replaced the dot
    expect(group).not.toContain("unread chat"); // keycap replaced the Chat count
    expect(group).toContain(`switches tabs here · double-tap ${modKey} to toggle global sidebar`);
    expect(group).toMatch(/class="icon-btn absolute right-0.5 size-5 pointer-events-none opacity-0"[^>]*aria-label="Mark Unread question read"/);

    // When Main tab is closed (not in openChatTabs), Chat row shows no bogus ⌘1 badge.
    liveShell({ section: "agents", threadId: recent.id, openChatTabs: [recent.id, unread.id], navScope: "item", navModHeld: true, threads });
    const closedMainGroup = chatGroup(renderToStaticMarkup(<AgentsNav />));
    expect(badges(closedMainGroup)).toEqual(["2", "1"]);
  });

  test("AgentsNav: ⌘ not held shows dots and counts; global / stepped-up shows the top-level ⌘N on Chat only", () => {
    liveShell({ section: "agents", threadId: main.id, openChatTabs: [main.id, unread.id], navScope: "item", threads });
    let html = renderToStaticMarkup(<AgentsNav />);
    expect(chatGroup(html)).toContain('data-scope-locked="true"');
    expect(badges(html)).toEqual([]);
    expect(html).toContain('aria-label="Unread"');
    expect(html).toContain('aria-label="1 unread chat"');

    liveShell({ section: "board", navScope: "global", navModHeld: true, threads });
    html = renderToStaticMarkup(<AgentsNav />);
    expect(html).not.toContain("data-scope-locked");
    expect(badges(html)).toEqual(["6"]);

    const { get } = liveShell({ section: "agents", threadId: main.id, openChatTabs: [main.id, unread.id], navScope: "item", navModHeld: true, threads });
    handleScopeStepUpShortcut(cmdEsc, get(), true);
    Object.assign(serverState, { navScope: "global" });
    expect(navScopeDisplay(get())).toBe("stepped-up");
    html = renderToStaticMarkup(<AgentsNav />);
    expect(html).not.toContain("data-scope-locked");
    expect(badges(html)).toEqual(["6"]);
  });
});
