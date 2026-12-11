import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { newId, nowIso, ORCHESTRATOR_ROLE, PodBrowserTab, type AgentId, type AgentRole, type WebApp } from "@helm/protocol";
import { handleScopeStepUpShortcut, handleSectionNumberShortcut } from "../components/AppShell";
import { browserTabMenuEntries, runBrowserTabMenuAction } from "../components/BrowserTabMenu";
import { AgentsNav, NavScopeFrame, PrimaryNav } from "../components/SidebarNav";
import { isShellShortcut } from "../lib/browser";
import type { DesktopBrowserApi } from "../lib/desktop-bridge";
import {
  effectiveNavScope, isScopeStepUpShortcut, lockedScopeItem, navScopeDisplay, resolveScopedNumber, scopeItemOf, shortcutBadge, stepUpLabel,
} from "../lib/nav-scope";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { BrowserView } from "../views/BrowserView";
import { installMockElectron } from "./mock-electron";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});

/** SSR renders read zustand's server snapshot (the initial state object), so patch that for render tests. */
function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: "https://example.com/", title: "Example", ...overrides });
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };
const gmailApp: WebApp = { id: "app_gmail", name: "Gmail", url: "https://mail.google.com/", order: 1, createdAt: nowIso() };
const orchestrator: AgentRole = { ...ORCHESTRATOR_ROLE, id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };

// Default sidebar order: Slack (1), Gmail (2), Browser (3), Board (4), Inbox (5), Macros (6), then Agents (7…).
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
  const run = (key: string) => handleSectionNumberShortcut(key, useHelmStore.getState());
  return { run, activated, get: () => useHelmStore.getState() };
}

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
    expect(scopeItemOf({ ...base, section: "browser" })?.tabs.map((t) => t.tabId)).toEqual([32, 30, 31]);
  });

  test("auto global on Board / Inbox / Agents, a 1-tab Web App or a 1-tab Browser", () => {
    for (const section of ["board", "inbox", "agents", "macros", "clips", "memory", "settings"]) {
      expect(effectiveNavScope({ ...base, section })).toBe("global");
    }
    expect(effectiveNavScope({ ...base, section: "app", activeAppId: "app_gmail" })).toBe("global");
    expect(effectiveNavScope({ ...base, section: "browser", browserTabs: [slackMain, docs] })).toBe("global");
    expect(effectiveNavScope({ ...base, section: "browser", browserTabs: [] })).toBe("global");
  });

  test("closing tabs down to one drops back to global", () => {
    expect(effectiveNavScope({ ...base, section: "app", activeAppId: "app_slack", browserTabs: [slackMain] })).toBe("global");
    expect(resolveScopedNumber("1", { ...base, section: "app", activeAppId: "app_slack", browserTabs: [slackMain] })).toBeUndefined();
  });

  test("an explicit step-up keeps a multi-tab item global", () => {
    expect(effectiveNavScope({ ...base, navScope: "global", section: "browser" })).toBe("global");
  });

  test("store: entering items requests item scope; top-level sections request global", () => {
    const { get } = liveShell({ section: "board", navScope: "global" });
    get().openBrowser(30);
    expect(get().navScope).toBe("item");
    expect(effectiveNavScope(get())).toBe("item");
    get().navigate("inbox");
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
    expect(stepUpLabel("⌘")).toBe("⌘Esc");
    expect(stepUpLabel("Ctrl")).toBe("Ctrl+Esc");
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
    const realPlatform = process.platform;
    beforeAll(async () => {
      handleInput = ((await import("../../electron/browser-manager")).BrowserManager.prototype as unknown as { handleInput: Handler }).handleInput;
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
      const self = {
        disposed: false, visibleId: 7, popouts: new Map(),
        win: { isDestroyed: () => false, webContents: { send: (channel: string, payload: unknown) => sent.push({ channel, payload }) } },
        focusShell: () => { shellFocused++; },
      };
      const press = (input: Record<string, unknown>) => {
        let prevented = false;
        handleInput.call(self, page, { preventDefault: () => { prevented = true; } },
          { type: "keyDown", meta: false, control: false, alt: false, shift: false, isAutoRepeat: false, ...input });
        return prevented;
      };
      return { press, sent, shellFocused: () => shellFocused, stopped: () => stopped };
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
  });
});

/* ------------------------------------------------------------------------ */
/* 4. Global scope navigation re-locks                                       */
/* ------------------------------------------------------------------------ */

describe("global scope: ⌘1–9 targets top-level items and re-locks", () => {
  test("after ⌘Esc, ⌘1 opens Slack and locks onto its 2 tabs", () => {
    const { run, get } = liveShell({ section: "browser", activeBrowserTabId: 30 });
    handleScopeStepUpShortcut(cmdEsc, get(), true);
    expect(run("1")).toBe(true);
    expect(get()).toMatchObject({ section: "app", activeAppId: "app_slack", navScope: "item" });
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
    expect(run("7")).toBe(true);
    expect(get()).toMatchObject({ section: "agents", agentRoleId: orchestrator.id });
    expect(effectiveNavScope(get())).toBe("global");
    expect(run("8")).toBe(false);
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
    const html = renderToStaticMarkup(<PrimaryNav count={0} boardWaiting={false} />);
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
    // Same visual pattern as Web App sub-tabs.
    expect(group).toMatch(/^aria-label="Browser tabs" data-browser-tabs="true" class="mt-0\.5 mb-1 ml-3\.5 flex flex-col gap-px border-l border-line pl-2"/);
  });

  test("the active Browser tab carries the highlight; the header highlights only on the start page", () => {
    renderState({ mode: "live", section: "browser", browserTabs: [docs, news], activeBrowserTabId: 31 });
    let html = renderToStaticMarkup(<PrimaryNav count={0} boardWaiting={false} />);
    expect(html).toMatch(/data-browser-tab="31"[^>]*class="[^"]*bg-active/);
    expect(html.slice(html.indexOf('data-browser-tab="31"'))).toContain('aria-current="page"');
    renderState({ browserTabs: [], activeBrowserTabId: undefined });
    html = renderToStaticMarkup(<PrimaryNav count={0} boardWaiting={false} />);
    expect(html).not.toContain("data-browser-tabs");
    expect(html.slice(html.indexOf('data-sidebar-key="section:browser"'))).toMatch(/aria-current="page"[^>]*title="Browser/);
  });

  test("BrowserView no longer renders the top tab strip; the start page keeps a draggable New tab header", () => {
    renderState({ mode: "live", section: "browser", browserTabs: [docs, news], activeBrowserTabId: 30 });
    let html = renderToStaticMarkup(<BrowserView />);
    expect(html).not.toContain('role="tablist"');
    expect(html).not.toContain('aria-label="Browser tabs"');
    expect(html).toContain('data-browser-chrome="true"');
    renderState({ browserTabs: [], activeBrowserTabId: undefined });
    html = renderToStaticMarkup(<BrowserView />);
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
/* 6. Visual scope attributes & badges                                       */
/* ------------------------------------------------------------------------ */

describe("visual scope highlighting", () => {
  const badges = (html: string) => [...html.matchAll(/data-scope-badge="(\d)"/g)].map((match) => match[1]);

  test("item scope (2-tab Slack): Slack group ringed with 1, 2 on its tabs; no top-level badges; workspace edge lit", () => {
    liveShell({ section: "app", activeAppId: "app_slack", activeAppTabs: { app_slack: 11 } });
    const html = renderToStaticMarkup(<PrimaryNav count={0} boardWaiting={false} />);
    expect(html).toContain('data-nav-scope="item"');
    const slack = html.slice(html.indexOf('data-app-id="app_slack"'), html.indexOf('data-app-id="app_gmail"'));
    expect(slack).toMatch(/data-scope-locked="true"[^>]*class="[^"]*ring-1 ring-\[color-mix\(in_srgb,var\(--c-fg\)_18%,transparent\)\] bg-hover\/40/);
    expect(badges(slack)).toEqual(["1", "2"]);
    expect(slack).toContain("Esc for global sidebar");
    expect(badges(html)).toEqual(["1", "2"]); // nothing else numbered
    expect(renderToStaticMarkup(<AgentsNav onCreate={() => {}} />)).not.toContain("data-scope-badge");
    const view = renderToStaticMarkup(<BrowserView />);
    expect(view).toContain('data-nav-scope="item"');
    expect(view).toMatch(/data-scope-edge="true" class="h-px shrink-0 transition-colors bg-\[color-mix/);
  });

  test("item scope (3-tab Browser): badges 1–3 on the Browser tabs in sidebar order", () => {
    liveShell({ section: "browser", activeBrowserTabId: 30 });
    const html = renderToStaticMarkup(<PrimaryNav count={0} boardWaiting={false} />);
    const browser = html.slice(html.indexOf('data-sidebar-key="section:browser"'), html.indexOf('data-sidebar-key="section:board"'));
    expect(browser).toContain('data-scope-locked="true"');
    expect(badges(browser)).toEqual(["1", "2", "3"]);
    expect(browser.indexOf('data-scope-badge="1"')).toBeGreaterThan(browser.indexOf('data-browser-tab="32"'));
    expect(renderToStaticMarkup(<BrowserView />)).toMatch(/data-browser-chrome="true" class="[^"]*shadow-\[inset_0_1px_0_color-mix/);
  });

  test("global scope: quiet 1…9 badges on top-level items and agents, no locked group", () => {
    liveShell({ section: "board" });
    const html = renderToStaticMarkup(<PrimaryNav count={0} boardWaiting={false} />);
    expect(html).toContain('data-nav-scope="global"');
    expect(html).not.toContain("data-scope-locked");
    expect(badges(html)).toEqual(["1", "2", "3", "4", "5", "6"]);
    // Quiet keycap (reads as a shortcut, never as a count) at reduced opacity while nothing was stepped out of.
    expect(html).toMatch(/data-scope-badge="1" class="[^"]*rounded-\[4px\] border border-line font-mono text-2xs[^"]*text-fg-3[^"]*opacity-60/);
    const agents = renderToStaticMarkup(<AgentsNav onCreate={() => {}} />);
    expect(badges(agents)).toEqual(["7"]);
    // Agent tooltips continue the top-level order (Apps & Workspace has 6 items here, so the first agent is 7).
    expect(agents).toMatch(/title="[^"]*  (⌘|Ctrl)7"/);
    const frame = renderToStaticMarkup(<NavScopeFrame><span /></NavScopeFrame>);
    expect(frame).toContain('data-nav-scope="global"');
    expect(frame).not.toContain("data-nav-stepped-up");
    expect(frame).not.toContain("ring-1");
  });

  test("stepped up from a multi-tab item: the whole top-level sidebar lights up with prominent badges", () => {
    const { get } = liveShell({ section: "browser", activeBrowserTabId: 30 });
    handleScopeStepUpShortcut(cmdEsc, get(), true);
    Object.assign(serverState, { navScope: "global" });
    const frame = renderToStaticMarkup(<NavScopeFrame><span /></NavScopeFrame>);
    expect(frame).toContain('data-nav-scope="global" data-nav-stepped-up="true"');
    expect(frame).toContain("ring-1 ring-inset ring-[color-mix(in_srgb,var(--c-fg)_16%,transparent)]");
    const html = renderToStaticMarkup(<PrimaryNav count={0} boardWaiting={false} />);
    expect(html).not.toContain("data-scope-locked");
    expect(badges(html)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(html).not.toMatch(/data-scope-badge="\d" class="[^"]*opacity-60/);
    const view = renderToStaticMarkup(<BrowserView />);
    expect(view).toContain('data-nav-scope="global"');
    expect(view).not.toContain("shadow-[inset_0_1px_0");
  });

  test("shortcut badges stop at 9", () => {
    expect(shortcutBadge(0)).toBe("1");
    expect(shortcutBadge(8)).toBe("9");
    expect(shortcutBadge(9)).toBeUndefined();
    expect(shortcutBadge(-1)).toBeUndefined();
  });
});
