import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { nowIso, PodBrowserTab, type WebApp } from "@helm/protocol";
import { AppShell, handleBrowserShortcut, mainNativeVisible, poppedOutSectionOf } from "../components/AppShell";
import { HorizontalTabBar, popoutTabs, showsHorizontalTabBar } from "../components/HorizontalTabBar";
import { PoppedOutPlaceholder } from "../components/PoppedOutPlaceholder";
import { cyclePopoutTab, handlePopoutShortcut, jumpToPopoutTab, PopoutShell, popoutToastPlacement } from "../components/PopoutShell";
import { ViewHeader } from "../components/ui";
import type { DesktopBrowserApi } from "../lib/desktop-bridge";
import { useDeveloperMode } from "../lib/dev-mode";
import { parsePopoutKey, popoutKeyForSection, POPOUT_SECTIONS, type PopoutKey, type PopoutTarget } from "../lib/popout";
import { useSidebarPrefs } from "../lib/sidebar-prefs";
import { canPopOut, shownElsewhere, useHelmStore, type HelmState } from "../store/useHelmStore";
import { BrowserView } from "../views/BrowserView";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();
afterEach(() => useDeveloperMode.getState().resetForTests());

const html = (element: ReactElement) => renderToStaticMarkup(element);
const tab = (overrides: Partial<PodBrowserTab> & { tabId: number }): PodBrowserTab =>
  PodBrowserTab.parse({ url: "https://app.slack.com/client", title: "Slack", ...overrides });
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/client", order: 0, createdAt: nowIso() };
const fakeNative = { setBounds() {}, openDevTools: async () => {} } as unknown as DesktopBrowserApi;
const uBlock = {
  id: "ubo", key: "ubo", name: "uBlock Origin", version: "1", description: "", bundled: true, enabled: true, loaded: true, path: "/x",
} as unknown as HelmState["browserExtensions"][number];
const target = (key: string): PopoutTarget => parsePopoutKey(key)!;

/** Two React passes: the first kicks off `lazy()` imports, the second renders them once resolved. */
async function renderLazy(element: () => ReactElement): Promise<string> {
  html(element());
  await import("../views/BrowserView");
  await new Promise((resolve) => setTimeout(resolve, 0));
  return html(element());
}

/** Run with a fake `document` (focusAddressBar) and `window.helmDesktop` (window.close). */
function withDom<T>(fn: (calls: string[]) => T): T {
  const calls: string[] = [];
  const g = globalThis as Record<string, unknown>;
  const prev = { document: g.document, window: g.window };
  const input = { focus: () => calls.push("address:focus"), select: () => calls.push("address:select") };
  g.document = { querySelector: (selector: string) => (selector.includes("Address") ? input : null), querySelectorAll: () => [] };
  g.window = { helmDesktop: { window: { close: async () => { calls.push("window:close"); } } } };
  try {
    return fn(calls);
  } finally {
    g.document = prev.document;
    g.window = prev.window;
  }
}

const keyEvent = (key: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) =>
  ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target: null, ...mods });

/* ------------------------------------------------------------------------ */

describe("Web App address bar chrome", () => {
  test("docked Web App: Back / Forward / Reload, Home, Address Bar, Extensions, DevTools, External, Take over and Pop out", () => {
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp], nativeBrowser: fakeNative, browserExtensions: [uBlock],
      browserTabs: [tab({ tabId: 8, appId: "app_slack", url: "https://app.slack.com/client/T1/C2", canGoBack: true })],
    });
    const view = html(<BrowserView />);
    const header = view.slice(view.indexOf("<header"), view.indexOf("</header>"));
    expect(header).toContain('data-webapp-chrome="app_slack"');
    expect(header).toContain('aria-label="Back in tab');
    expect(header).toContain('aria-label="Forward in tab');
    expect(header).toContain('aria-label="Reload');
    // Away from home (`/client/T1/C2` vs `/client`): the Home button is enabled.
    expect(header).toMatch(/<button type="button" data-no-drag="true" class="no-drag icon-btn relative size-7" title="Back to Slack home" aria-label="Back to Slack home">/);
    expect(header).toContain('aria-label="Address"');
    expect(header).toContain('value="https://app.slack.com/client/T1/C2"');
    expect(header).toContain("data-extension-actions");
    // DevTools Inspect button is gated behind Developer Mode.
    expect(header).not.toContain('aria-label="Inspect (DevTools · F12)"');
    expect(header).toContain('aria-label="Open in external browser"');
    expect(header).toContain("Take over");
    expect(header).toContain('data-popout-button="app:app_slack"');
    expect(header).toContain('title="Pop out into separate window"');
    expect(header).not.toContain("data-dock-button");
    expect(view).not.toContain("data-horizontal-tab-bar");
    // No Browser-only side panel for Web Apps.
    expect(view).not.toContain("data-browser-side-panel");

    useDeveloperMode.getState().setDeveloperMode(true);
    const devView = html(<BrowserView />);
    const devHeader = devView.slice(devView.indexOf("<header"), devView.indexOf("</header>"));
    expect(devHeader).toContain('aria-label="Inspect (DevTools · F12)"');
  });

  test("Home is disabled at the home URL; before the tab exists the header keeps its shape", () => {
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp], nativeBrowser: fakeNative,
      browserTabs: [tab({ tabId: 8, appId: "app_slack", url: "https://app.slack.com/client" })],
    });
    expect(html(<BrowserView />)).toMatch(/title="Back to Slack home" aria-label="Back to Slack home" disabled="">/);
    renderState({ browserTabs: [] });
    const opening = html(<BrowserView />);
    expect(opening).toContain('data-webapp-chrome="app_slack"');
    expect(opening).toContain("data-address-placeholder");
    expect(opening).toContain("Opening Slack…");
    expect(opening).toContain('data-popout-button="app:app_slack"');
  });

  test("without a pop-out bridge there is no Pop out button", () => {
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp],
      browserTabs: [tab({ tabId: 8, appId: "app_slack" })],
    });
    expect(html(<BrowserView />)).not.toContain("data-popout-button");
  });

  test("⌘L focuses the Address Bar in a Web App too (⇧⌘C copies the URL)", () => {
    renderState({ mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp], browserTabs: [tab({ tabId: 8, appId: "app_slack" })] });
    withDom((calls) => {
      expect(handleBrowserShortcut("l", useHelmStore.getState())).toBe(true);
      expect(calls).toEqual(["address:focus", "address:select"]);
    });
    const shell = readFileSync(join(import.meta.dir, "../components/AppShell.tsx"), "utf8");
    expect(shell).not.toContain("else void copyUrl(tab.url);");
  });
});

describe("Browser pop-out buttons", () => {
  test("docked Browser offers Pop out on the tab header and the Start Page header", () => {
    renderState({ mode: "live", section: "browser", nativeBrowser: fakeNative, browserTabs: [tab({ tabId: 5, url: "https://x.dev/" })] });
    expect(html(<BrowserView />)).toMatch(/data-browser-chrome="true"[\s\S]*data-popout-button="section:browser"/);
    renderState({ browserTabs: [] });
    expect(html(<BrowserView />)).toMatch(/data-browser-chrome="empty"[\s\S]*data-popout-button="section:browser"/);
  });

  test("a popped-out Browser shows the placeholder in the main window", () => {
    renderState({ mode: "live", section: "browser", nativeBrowser: fakeNative, poppedOutTargets: ["section:browser"], browserTabs: [tab({ tabId: 5 })] });
    const view = html(<BrowserView />);
    expect(view).toContain('data-popped-out="section:browser"');
    expect(view).toContain("Browser is open in a separate window");
    expect(view).not.toContain('data-native-tab="5"');
  });
});

/* ------------------------------------------------------------------------ */

describe("HorizontalTabBar", () => {
  const appTarget = target("app:app_slack");
  const browserTarget = target("section:browser");

  test("which pop-outs show the strip, and which tabs it lists", () => {
    const tabs = [tab({ tabId: 1, appId: "app_slack" }), tab({ tabId: 2, url: "https://a.dev/" }), tab({ tabId: 3, url: "https://b.dev/", pinned: true })];
    expect(showsHorizontalTabBar(undefined, tabs)).toBe(false);
    expect(showsHorizontalTabBar(appTarget, tabs)).toBe(false);
    expect(showsHorizontalTabBar(appTarget, [...tabs, tab({ tabId: 4, appId: "app_slack" })])).toBe(true);
    expect(showsHorizontalTabBar(browserTarget, [])).toBe(true);
    expect(showsHorizontalTabBar(target("section:board"), tabs)).toBe(false);
    expect(popoutTabs(tabs, browserTarget).map((item) => item.tabId)).toEqual([3, 2]);
    expect(popoutTabs(tabs, appTarget).map((item) => item.tabId)).toEqual([1]);
  });

  test("single-tab Web App pop-out: no strip; its header is the titlebar with + and Dock (no Pop out)", () => {
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp], nativeBrowser: fakeNative, popoutTarget: appTarget,
      browserTabs: [tab({ tabId: 1, appId: "app_slack" })],
    });
    const view = html(<BrowserView popoutTarget={appTarget} />);
    expect(view).not.toContain("data-horizontal-tab-bar");
    expect(view).not.toContain("data-popout-button");
    expect(view).toContain('data-dock-button="app:app_slack"');
    expect(view).toContain('aria-label="New tab (');
    expect(view).toMatch(/data-webapp-chrome="app_slack" class="[^"]*h-\[52px\]/);
  });

  test("a second (agent-opened) tab brings the strip in automatically, with the agent indicator", () => {
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp], nativeBrowser: fakeNative, popoutTarget: appTarget,
      activeAppTabs: { app_slack: 1 },
      browserTabs: [tab({ tabId: 1, appId: "app_slack", title: "Slack | #ops" }), tab({ tabId: 2, appId: "app_slack", title: "Thread", agentActive: true })],
    });
    const view = html(<BrowserView popoutTarget={appTarget} />);
    expect(view).toContain('data-horizontal-tab-bar="app:app_slack"');
    expect(view).toContain('data-horizontal-tab="1"');
    expect(view).toContain('data-horizontal-tab="2"');
    expect(view).toContain('aria-label="Agent is working on this tab"');
    expect(view).toContain('title="Agent is working on this tab"');
    // Both tabs closable (2+ tabs); the strip owns + and Dock; the header below it is a sleek 44px row.
    expect(view).toContain('aria-label="Close Slack | #ops"');
    expect(view).toContain('aria-label="Close Thread"');
    expect(view).toMatch(/data-webapp-chrome="app_slack" class="[^"]*h-\[44px\] px-3/);
    const header = view.slice(view.indexOf("data-webapp-chrome"), view.indexOf("</header>"));
    expect(header).not.toContain("data-dock-button");
    expect(header).not.toContain("--wc-pad");
    expect(view.indexOf("data-horizontal-tab-bar")).toBeLessThan(view.indexOf("data-webapp-chrome"));
  });

  test("Browser pop-out: always a strip — pinned, regular, agent, takeover, audio, close, + and Dock", () => {
    renderState({
      mode: "live", section: "browser", nativeBrowser: fakeNative, popoutTarget: browserTarget, activeBrowserTabId: 2,
      browserTabs: [
        tab({ tabId: 2, url: "https://a.dev/", title: "Alpha", agentActive: true }),
        tab({ tabId: 3, url: "https://b.dev/", title: "Pinned docs", pinned: true }),
        tab({ tabId: 4, url: "https://c.dev/", title: "Gamma", paused: true }),
        tab({ tabId: 9, appId: "app_slack" }),
      ],
      browserTabMeta: { 4: { zoomFactor: 1, audible: true, muted: false } },
    });
    const bar = html(<HorizontalTabBar target={browserTarget} />);
    expect([...bar.matchAll(/data-horizontal-tab="(\d+)"/g)].map((match) => match[1])).toEqual(["3", "2", "4"]);
    expect(bar).toMatch(/data-horizontal-tab="3" data-pinned="true"[^>]*class="[^"]*w-10 shrink-0/);
    expect(bar).toContain('aria-label="Pinned"');
    expect(bar).not.toContain('aria-label="Close Pinned docs"');
    expect(bar).toContain('aria-label="Close Alpha"');
    expect(bar).toContain('aria-label="Agent is working on this tab"');
    expect(bar).toContain('aria-label="Human takeover active"');
    expect(bar).toContain('aria-label="Mute Gamma"');
    expect(bar).toMatch(/data-horizontal-tab="2"[^>]*aria-selected="true"|aria-selected="true"[^>]*data-horizontal-tab="2"/);
    expect(bar).toContain('title="New tab (');
    expect(bar).toContain('data-dock-button="section:browser"');
    expect(bar).toMatch(/data-drag-region="true" class="h-full min-w-6 flex-1"/);
    expect(bar).toMatch(/^<div data-drag-region="true" data-horizontal-tab-bar="section:browser" class="[^"]*h-\[40px\]/);
    expect(bar).not.toContain('data-horizontal-tab="9"');

    const view = html(<BrowserView popoutTarget={browserTarget} />);
    expect(view).toMatch(/data-browser-chrome="true" class="[^"]*h-\[44px\] px-3/);
    expect(view).not.toContain("data-popout-button");
  });

  test("docked Browser renders HorizontalTabBar (without Dock) when tabs exist; multi-tab Web App renders docked strip while single-tab stays flat", () => {
    renderState({
      mode: "live", section: "browser", nativeBrowser: fakeNative, activeBrowserTabId: 5,
      browserTabs: [tab({ tabId: 5, url: "https://x.dev/", title: "X" }), tab({ tabId: 6, url: "https://y.dev/", title: "Y" })],
    });
    const browserHtml = html(<BrowserView />);
    expect(browserHtml).toContain('data-horizontal-tab-bar="section:browser"');
    expect(browserHtml).toContain('data-docked="true"');
    expect(browserHtml).not.toContain('data-dock-button="section:browser"');
    expect(browserHtml).toContain('data-horizontal-tab="5"');
    expect(browserHtml).toContain('data-horizontal-tab="6"');

    // Docked multi-tab Web App shows the docked strip; single-tab Web App stays flat.
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp], nativeBrowser: fakeNative,
      activeAppTabs: { app_slack: 1 },
      browserTabs: [tab({ tabId: 1, appId: "app_slack", title: "Slack 1" }), tab({ tabId: 2, appId: "app_slack", title: "Slack 2" })],
    });
    const multiAppHtml = html(<BrowserView />);
    expect(multiAppHtml).toContain('data-horizontal-tab-bar="app:app_slack"');
    expect(multiAppHtml).toContain('data-docked="true"');
    expect(multiAppHtml).not.toContain('data-dock-button="app:app_slack"');
  });

  test("Browser pop-out start page: the strip still shows + and Dock (no empty header)", () => {
    renderState({ mode: "live", section: "browser", nativeBrowser: fakeNative, popoutTarget: browserTarget, browserTabs: [] });
    const view = html(<BrowserView popoutTarget={browserTarget} />);
    expect(view).toContain('data-horizontal-tab-bar="section:browser"');
    expect(view).toContain('data-dock-button="section:browser"');
    expect(view).not.toContain('data-browser-chrome="empty"');
    expect(view).toContain('aria-label="Open URL"');
  });
});

/* ------------------------------------------------------------------------ */

describe("sidebar pop-out controls", () => {
  // The live shell renders the whole sidebar when expanded: PrimaryNav, AgentsNav and the bottom Clips / Settings items (Memory lives inside Settings).
  const sidebarSections = POPOUT_SECTIONS.filter((section) => section !== "memory");
  const sidebar = () => {
    useSidebarPrefs.setState({ collapsed: false });
    try { return html(<AppShell />); } finally { useSidebarPrefs.setState({ collapsed: true }); }
  };

  test("every left-hand item offers Pop out on hover", () => {
    renderState({ mode: "live", webApps: [slackApp], nativeBrowser: fakeNative, sidebarOrder: [] });
    const nav = sidebar();
    for (const key of ["app:app_slack", ...sidebarSections.map(popoutKeyForSection)]) {
      expect(nav).toContain(`data-sidebar-popout="${key}"`);
    }
    expect(nav).not.toContain('data-sidebar-popout="section:memory"');
    expect(nav).toContain('aria-label="Pop out Slack"');
    expect(nav).toContain('aria-label="Pop out Chat"');
    expect(nav).toContain('aria-label="Pop out Settings"');
    expect(nav).toContain('title="Pop out into separate window"');
    expect(nav).not.toContain("data-sidebar-dock");
    // Rows with two hover actions (Pop out + `+`) reserve more room than single-action rows.
    expect(nav).toMatch(/data-app-id="app_slack"[\s\S]*?group-hover:pr-12/);
    expect(nav).toMatch(/data-sidebar-key="section:board"[\s\S]*?group-hover:pr-7/);
  });

  test("popped-out items show the at-rest mark and a hover Dock button", () => {
    const keys: PopoutKey[] = ["app:app_slack", ...sidebarSections.map(popoutKeyForSection)];
    renderState({ mode: "live", webApps: [slackApp], nativeBrowser: fakeNative, sidebarOrder: [], poppedOutTargets: keys, poppedOutApps: ["app_slack"] });
    const nav = sidebar();
    for (const key of keys) expect(nav).toContain(`data-sidebar-dock="${key}"`);
    expect(nav).not.toContain("data-sidebar-popout");
    expect(nav.match(/aria-label="Open in separate window"/g)?.length).toBe(keys.length);
    expect(nav).toContain('aria-label="Dock Board back into Helm"');
  });

  test("without a pop-out bridge: no hover buttons", () => {
    renderState({ mode: "live", webApps: [slackApp], sidebarOrder: [] });
    expect(canPopOut(useHelmStore.getState())).toBe(false);
    const nav = sidebar();
    expect(nav).not.toContain("data-sidebar-popout");
    expect(nav).not.toContain("data-sidebar-dock");
  });

  test("ViewHeader pops its section out from the main window only", () => {
    renderState({ mode: "live", section: "board", nativeBrowser: fakeNative });
    expect(html(<ViewHeader title="Board" />)).toContain('data-header-popout="section:board"');
    renderState({ section: "agents" });
    expect(html(<ViewHeader title="Chat" />)).not.toContain("data-header-popout");
    renderState({ section: "board", popoutTarget: target("section:board") });
    expect(html(<ViewHeader title="Board" />)).not.toContain("data-header-popout");
  });
});

/* ------------------------------------------------------------------------ */

describe("PoppedOutPlaceholder", () => {
  test("Focus window + Dock back into Helm for an app or a section", () => {
    renderState({ webApps: [slackApp] });
    const app = html(<PoppedOutPlaceholder target={target("app:app_slack")} />);
    expect(app).toContain('data-popped-out="app:app_slack"');
    expect(app).toContain('data-webapp-popped-out="app_slack"');
    expect(app).toContain("Slack is open in a separate window");
    expect(app).toContain("Closing the pop-out window automatically brings Slack back here without losing your session.");
    expect(app).toContain(">Focus window</button>");
    expect(app).toContain(">Dock back into Helm</button>");
    const memory = html(<PoppedOutPlaceholder target={target("section:memory")} />);
    expect(memory).toContain("Memory is open in a separate window");
    expect(memory).not.toContain("data-webapp-popped-out");
  });

  test("the main window shows it for every popped-out section, and for a popped-out Web App", () => {
    for (const section of ["board", "apps", "agents", "clips", "memory", "settings"] as const) {
      renderState({ mode: "live", section, poppedOutTargets: [popoutKeyForSection(section)] });
      expect(poppedOutSectionOf(useHelmStore.getState())).toBe(section);
      const shell = html(<AppShell />);
      expect(shell).toContain(`data-popped-out="section:${section}"`);
      expect(shell).toContain("Dock back into Helm");
    }
    renderState({ section: "board", poppedOutTargets: [] });
    expect(poppedOutSectionOf(useHelmStore.getState())).toBeUndefined();
    renderState({ mode: "live", section: "app", activeAppId: "app_slack", webApps: [slackApp], poppedOutTargets: ["app:app_slack"] });
    expect(html(<BrowserView />)).toContain('data-popped-out="app:app_slack"');
  });

  test("a popped-out Web App / Browser leaves no native view on screen in the main window (toast stays centered)", () => {
    renderState({ mode: "live", section: "app", activeAppId: "app_slack", nativeBrowser: fakeNative, poppedOutTargets: [] });
    expect(mainNativeVisible(useHelmStore.getState())).toBe(true);
    renderState({ poppedOutTargets: ["app:app_slack"] });
    expect(mainNativeVisible(useHelmStore.getState())).toBe(false);
    renderState({ section: "browser", poppedOutTargets: ["section:browser"] });
    expect(mainNativeVisible(useHelmStore.getState())).toBe(false);
    renderState({ poppedOutTargets: [] });
    expect(mainNativeVisible(useHelmStore.getState())).toBe(true);
    // Inside a pop-out window nothing is ever "elsewhere".
    expect(shownElsewhere({ popoutTarget: target("section:browser"), poppedOutTargets: ["section:browser"], poppedOutApps: [] }, "section:browser")).toBe(false);
  });
});

/* ------------------------------------------------------------------------ */

describe("PopoutShell", () => {
  test("app:<id> renders the live Web App (never the placeholder), even before the pod is live", async () => {
    const appTarget = target("app:app_slack");
    renderState({
      mode: "connecting", section: "app", activeAppId: "app_slack", nativeBrowser: fakeNative, popoutTarget: appTarget,
      poppedOutTargets: ["app:app_slack"], poppedOutApps: ["app_slack"], browserTabs: [tab({ tabId: 1, appId: "app_slack" })],
    });
    const shell = await renderLazy(() => <PopoutShell target={appTarget} />);
    expect(shell).toContain('data-popout-shell="app:app_slack"');
    // Web Apps aren't listed yet: the window still shows its tab, named from the page.
    expect(shell).toContain('data-webapp-chrome="app_slack"');
    expect(shell).toContain('data-native-tab="1"');
    expect(shell).not.toContain("data-popped-out");
    expect(shell).not.toContain("Web app not found");
  });

  test("section:browser renders the live Browser with its tab strip", async () => {
    const browserTarget = target("section:browser");
    renderState({
      mode: "live", section: "browser", nativeBrowser: fakeNative, popoutTarget: browserTarget, poppedOutTargets: ["section:browser"],
      browserTabs: [tab({ tabId: 5, url: "https://x.dev/", title: "X" })], activeBrowserTabId: 5,
    });
    const shell = await renderLazy(() => <PopoutShell target={browserTarget} />);
    expect(shell).toContain('data-horizontal-tab-bar="section:browser"');
    expect(shell).toContain('data-native-tab="5"');
    expect(shell).not.toContain("data-popped-out");
  });

  test("non-browser sections render with the Dock title bar (and a connecting screen before live)", async () => {
    for (const section of ["board", "apps", "agents", "clips", "memory", "settings"] as const) {
      const sectionTarget = target(`section:${section}`);
      renderState({ mode: "connecting", section, popoutTarget: sectionTarget });
      const connecting = html(<PopoutShell target={sectionTarget} />);
      expect(connecting).toContain(`data-popout-titlebar="section:${section}"`);
      expect(connecting).toContain(`data-dock-button="section:${section}"`);
      expect(connecting).toContain(`data-popout-connecting="section:${section}"`);
    }
    const board = target("section:board");
    renderState({ mode: "live", section: "board", popoutTarget: board, streamOnline: true });
    const live = html(<PopoutShell target={board} />);
    expect(live).toMatch(/data-popout-titlebar="section:board" class="[^"]*h-\[40px\]/);
    expect(live).toContain(">Board</span>");
    expect(live).toContain("Live");
    expect(live).toContain("Dock back into Helm");
    expect(live).not.toContain("data-popped-out");
    expect(live).not.toContain("data-header-popout");
    expect(live).not.toContain("data-popout-connecting");
  });

  test("toast sits over the header strip while a native tab is on screen", () => {
    const browserTarget = target("section:browser");
    renderState({ mode: "live", section: "browser", nativeBrowser: fakeNative, popoutTarget: browserTarget, browserTabs: [tab({ tabId: 5 })] });
    expect(popoutToastPlacement(useHelmStore.getState(), browserTarget, false)).toBe("top");
    expect(popoutToastPlacement(useHelmStore.getState(), browserTarget, true)).toBe("center");
    renderState({ browserTabs: [] });
    expect(popoutToastPlacement(useHelmStore.getState(), browserTarget, false)).toBe("center");
    expect(popoutToastPlacement(useHelmStore.getState(), target("section:board"), false)).toBe("center");
  });

  test("PopoutShell runs no main-only singletons", () => {
    const shell = readFileSync(join(import.meta.dir, "../components/PopoutShell.tsx"), "utf8");
    for (const banned of ["installPointAskBridge", "installDeepLinkBridge", "startSlackSessionSync", "setAppBadge", "startNavHistoryTracking", "syncDictationShortcut"]) {
      expect(shell).not.toContain(banned);
    }
  });
});

describe("pop-out keyboard shortcuts", () => {
  const appTarget = target("app:app_slack");
  const browserTarget = target("section:browser");
  const recorder = () => {
    const calls: string[] = [];
    const actions = {
      closeBrowserTab: async (tabId: number) => { calls.push(`close:${tabId}`); },
      newWebAppTab: async (appId: string) => { calls.push(`new:${appId}`); return tab({ tabId: 99, appId }); },
      updateBrowserTab: async () => ({ tab: undefined, tabs: [] }),
      notify: (text: string) => calls.push(`notify:${text}`),
    } as unknown as Partial<HelmState>;
    return { calls, actions };
  };

  test("Web App pop-out: ⌘1–9 / Ctrl+Tab pick its tabs, ⌘T opens one, ⌘W closes a tab then the window, ⌘L focuses the address", () => {
    const { calls, actions } = recorder();
    renderState({
      mode: "live", section: "app", activeAppId: "app_slack", popoutTarget: appTarget, activeAppTabs: { app_slack: 1 }, webApps: [slackApp],
      browserTabs: [tab({ tabId: 1, appId: "app_slack" }), tab({ tabId: 2, appId: "app_slack" }), tab({ tabId: 3, appId: "app_slack" }), tab({ tabId: 7 })],
      ...actions,
    });
    const state = () => useHelmStore.getState();
    const press = (key: string, mods = {}) => withDom(() => handlePopoutShortcut(keyEvent(key, mods), state(), appTarget, true));
    expect(press("2", { metaKey: true })).toBe(true);
    expect(state().activeAppTabs.app_slack).toBe(2);
    expect(press("9", { metaKey: true })).toBe(true);
    expect(state().activeAppTabs.app_slack).toBe(3);
    expect(press("1", { ctrlKey: true })).toBe(false); // Ctrl+1 isn't the macOS modifier
    expect(press("Tab", { ctrlKey: true })).toBe(true);
    expect(state().activeAppTabs.app_slack).toBe(1);
    expect(press("Tab", { ctrlKey: true, shiftKey: true })).toBe(true);
    expect(state().activeAppTabs.app_slack).toBe(3);
    expect(press("t", { metaKey: true })).toBe(true);
    expect(calls).toContain("new:app_slack");
    expect(press("w", { metaKey: true })).toBe(true);
    expect(calls).toContain("close:3");
    withDom((dom) => {
      expect(handlePopoutShortcut(keyEvent("l", { metaKey: true }), state(), appTarget, true)).toBe(true);
      expect(dom).toContain("address:focus");
    });
    // ⌘[ belongs to the main window's app stack.
    expect(press("[", { metaKey: true })).toBe(false);

    renderState({ browserTabs: [tab({ tabId: 1, appId: "app_slack" })], activeAppTabs: { app_slack: 1 } });
    withDom((dom) => {
      expect(handlePopoutShortcut(keyEvent("w", { metaKey: true }), state(), appTarget, true)).toBe(true);
      expect(dom).toEqual(["window:close"]);
    });
  });

  test("Browser pop-out: tab jumps and cycling stay within regular Browser tabs; ⌘W on the start page closes the window", () => {
    const { calls, actions } = recorder();
    renderState({
      mode: "live", section: "browser", popoutTarget: browserTarget, activeBrowserTabId: 2,
      browserTabs: [tab({ tabId: 2, url: "https://a.dev/" }), tab({ tabId: 3, url: "https://b.dev/", pinned: true }), tab({ tabId: 8, appId: "app_slack" })],
      ...actions,
    });
    const state = () => useHelmStore.getState();
    expect(jumpToPopoutTab(state(), browserTarget, 1)).toBe(true);
    expect(state().activeBrowserTabId).toBe(3); // pinned first
    expect(cyclePopoutTab(state(), browserTarget, 1)).toBe(true);
    expect(state().activeBrowserTabId).toBe(2);
    expect(cyclePopoutTab(state(), browserTarget, 1)).toBe(true);
    expect(state().activeBrowserTabId).toBe(3);
    expect(withDom(() => handlePopoutShortcut(keyEvent("w", { ctrlKey: true }), state(), browserTarget, false))).toBe(true);
    expect(calls).toContain("close:3");
    renderState({ browserTabs: [] });
    withDom((dom) => {
      expect(handlePopoutShortcut(keyEvent("w", { ctrlKey: true }), state(), browserTarget, false)).toBe(true);
      expect(dom).toEqual(["window:close"]);
    });
  });

  test("section pop-out: ⌘W closes (docks) the window; browser keys are left alone", () => {
    const board = target("section:board");
    renderState({ mode: "live", section: "board", popoutTarget: board });
    withDom((dom) => {
      expect(handlePopoutShortcut(keyEvent("w", { metaKey: true }), useHelmStore.getState(), board, true)).toBe(true);
      expect(dom).toEqual(["window:close"]);
      expect(handlePopoutShortcut(keyEvent("t", { metaKey: true }), useHelmStore.getState(), board, true)).toBe(false);
      expect(handlePopoutShortcut(keyEvent("1", { metaKey: true }), useHelmStore.getState(), board, true)).toBe(false);
    });
  });
});
