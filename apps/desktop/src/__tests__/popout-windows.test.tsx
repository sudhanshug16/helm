import { afterEach, describe, expect, test } from "bun:test";
import {
  POPOUT_SECTIONS, isBrowserPopoutTarget, isPopoutSection, isTargetPoppedOut, parsePopoutKey, popoutKeyForApp,
  popoutKeyForSection, popoutLabel, popoutSectionLabel, popoutTargetFromSearch, poppedOutAppIds, type PopoutKey,
} from "../lib/popout";
import { nativeViewportHidden } from "../components/NativeOverlay";
import type { DesktopAppRouteEvent, DesktopBrowserApi, DesktopOpenSectionTarget } from "../lib/desktop-bridge";
import { navTab, popoutView, useHelmStore, type HelmState } from "../store/useHelmStore";

/* ------------------------------------------------------------------------ */
/* Shared model (src/lib/popout.ts)                                          */
/* ------------------------------------------------------------------------ */

describe("pop-out keys", () => {
  test("app and section keys round-trip; anything else is rejected", () => {
    expect(popoutKeyForApp("app_slack")).toBe("app:app_slack");
    expect(popoutKeyForSection("board")).toBe("section:board");
    expect(parsePopoutKey("app:app_slack")).toEqual({ kind: "app", appId: "app_slack", key: "app:app_slack" });
    expect(parsePopoutKey("section:browser")).toEqual({ kind: "section", section: "browser", key: "section:browser" });
    for (const bad of ["section:app", "section:inbox", "section:nope", "app_gmail", "section:", "app:", "app: ", "board", "", undefined, null]) expect(parsePopoutKey(bad)).toBeUndefined();
    for (const section of POPOUT_SECTIONS) expect(parsePopoutKey(popoutKeyForSection(section))?.key).toBe(`section:${section}`);
    expect(isPopoutSection("memory")).toBe(true);
    expect(isPopoutSection("app")).toBe(false);
  });

  test("the window's target comes from `?popout=`", () => {
    expect(popoutTargetFromSearch("?popout=app%3Aapp_slack")).toEqual({ kind: "app", appId: "app_slack", key: "app:app_slack" });
    expect(popoutTargetFromSearch("?x=1&popout=section:clips")?.key).toBe("section:clips");
    expect(popoutTargetFromSearch("")).toBeUndefined();
    expect(popoutTargetFromSearch("?popout=garbage")).toBeUndefined();
  });

  test("helpers: browser-bearing targets, app ids, membership and labels", () => {
    expect(isBrowserPopoutTarget(parsePopoutKey("app:a"))).toBe(true);
    expect(isBrowserPopoutTarget(parsePopoutKey("section:browser"))).toBe(true);
    expect(isBrowserPopoutTarget(parsePopoutKey("section:board"))).toBe(false);
    expect(isBrowserPopoutTarget(undefined)).toBe(false);
    const keys: PopoutKey[] = ["app:a", "section:board", "app:b", "section:browser"];
    expect(poppedOutAppIds(keys)).toEqual(["a", "b"]);
    expect(isTargetPoppedOut(keys, "section:board")).toBe(true);
    expect(isTargetPoppedOut(keys, "section:memory")).toBe(false);
    expect(popoutSectionLabel("agents")).toBe("Chat");
    expect(popoutLabel(parsePopoutKey("app:a")!, [{ id: "a", name: "Slack" }])).toBe("Slack");
    expect(popoutLabel(parsePopoutKey("app:zz")!, [])).toBe("zz");
    expect(popoutLabel(parsePopoutKey("section:memory")!, [])).toBe("Memory");
  });
});

/* ------------------------------------------------------------------------ */
/* Renderer: store + native viewport in a pop-out window                     */
/* ------------------------------------------------------------------------ */

describe("store in a pop-out window", () => {
  const initial: HelmState = { ...useHelmStore.getInitialState() };
  afterEach(() => {
    useHelmStore.getState().bindNativeBrowser(undefined);
    useHelmStore.setState(initial, true);
  });

  function fakeNative() {
    const handlers: { route?: (route: DesktopAppRouteEvent) => void; section?: (target: DesktopOpenSectionTarget) => void } = {};
    const calls: string[] = [];
    const api = {
      onTabsChanged: () => () => {},
      onAppRoute: (fn: (route: DesktopAppRouteEvent) => void) => { handlers.route = fn; return () => {}; },
      onOpenSection: (fn: (target: DesktopOpenSectionTarget) => void) => { handlers.section = fn; return () => {}; },
      setWebApps: () => calls.push("setWebApps"),
      listTabs: async () => [],
      updateTab: async () => { calls.push("updateTab"); return { tab: undefined, tabs: [] }; },
    } as unknown as DesktopBrowserApi;
    return { api, handlers, calls };
  }

  test("the main window follows routes and docked-back sections", () => {
    const native = fakeNative();
    useHelmStore.setState({ section: "board" });
    useHelmStore.getState().bindNativeBrowser(native.api);
    expect(native.calls).toContain("setWebApps");
    native.handlers.section!({ section: "memory" });
    expect(useHelmStore.getState()).toMatchObject({ section: "settings", settingsTab: "memory" });
    native.handlers.section!({ section: "settings" });
    expect(useHelmStore.getState().section).toBe("settings");
    native.handlers.section!({ section: "browser", tabId: 9 });
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 9 });
    native.handlers.route!({ appId: "app_slack", tabId: 3 });
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack" });
  });

  test("a Web App pop-out stays on its app, follows only its own routes, and never syncs Web Apps", () => {
    const target = parsePopoutKey("app:app_slack")!;
    useHelmStore.setState({ popoutTarget: target, ...popoutView(target), activeAppTabs: {} });
    const native = fakeNative();
    useHelmStore.getState().bindNativeBrowser(native.api);
    expect(native.calls).not.toContain("setWebApps");
    native.handlers.route!({ appId: "app_gmail", tabId: 4 });
    native.handlers.section!({ section: "board" });
    native.handlers.section!({ section: "browser", tabId: 9 });
    expect(useHelmStore.getState()).toMatchObject({ section: "app", activeAppId: "app_slack", activeAppTabs: {} });
    native.handlers.route!({ appId: "app_slack", tabId: 3 });
    expect(useHelmStore.getState().activeAppTabs).toEqual({ app_slack: 3 });
  });

  test("reopenClosedBrowserTab in a Web App pop-out never switches its section to browser, and popped-out notifications do not stick appUnread", async () => {
    const target = parsePopoutKey("app:app_slack")!;
    let onNotif: ((n: { id: string; tabId: number; appId?: string; source: "slack"; title: string; body: string; pageUrl: string; receivedAt: string }) => void) | undefined;
    const api = {
      onTabsChanged: () => () => {},
      onNotification: (fn: typeof onNotif) => { onNotif = fn; return () => {}; },
      setWebApps: () => {},
      listTabs: async () => [],
      reopenClosedTab: async () => ({ tab: { tabId: 9, url: "https://example.com", title: "Ex", pinned: false, active: true, loading: false, canGoBack: false, canGoForward: false, paused: false, agentActive: false }, tabs: [] }),
    } as unknown as DesktopBrowserApi;
    useHelmStore.setState({ popoutTarget: target, ...popoutView(target), poppedOutApps: ["app_slack"], poppedOutTargets: ["app:app_slack"] });
    useHelmStore.getState().bindNativeBrowser(api);
    await useHelmStore.getState().reopenClosedBrowserTab();
    expect(useHelmStore.getState().section).toBe("app");
    onNotif!({ id: "n1", tabId: 1, appId: "app_slack", source: "slack", title: "Hi", body: "Ping", pageUrl: "https://app.slack.com", receivedAt: new Date().toISOString() });
    expect(useHelmStore.getState().appUnread).toEqual({});
  });

  test("a Browser pop-out follows Browser tab reveals only", () => {
    const target = parsePopoutKey("section:browser")!;
    useHelmStore.setState({ popoutTarget: target, ...popoutView(target) });
    const native = fakeNative();
    useHelmStore.getState().bindNativeBrowser(native.api);
    native.handlers.section!({ section: "settings-permissions" });
    expect(useHelmStore.getState().section).toBe("browser");
    native.handlers.section!({ section: "browser", tabId: 12 });
    expect(useHelmStore.getState()).toMatchObject({ section: "browser", activeBrowserTabId: 12 });
  });

  test("popoutView pins a pop-out's section", () => {
    expect(popoutView(undefined)).toEqual({});
    expect(popoutView(parsePopoutKey("app:a"))).toEqual({ section: "app", activeAppId: "a" });
    expect(popoutView(parsePopoutKey("section:clips"))).toEqual({ section: "clips", activeAppId: undefined });
  });

  test("tab history: the main window's popped-out Browser has no page; the Browser pop-out does", () => {
    const tabs = [{ tabId: 5, url: "https://x.dev/", title: "X", pinned: false, active: true, loading: false, canGoBack: true, canGoForward: false, paused: false, agentActive: false }];
    const base = { ...useHelmStore.getState(), section: "browser" as const, browserTabs: tabs, activeBrowserTabId: 5, poppedOutTargets: ["section:browser" as const] };
    expect(navTab(base)).toBeUndefined();
    expect(navTab({ ...base, poppedOutTargets: [] })?.tabId).toBe(5);
    expect(navTab({ ...base, popoutTarget: parsePopoutKey("section:browser") })?.tabId).toBe(5);
    // A Web App pop-out shows its own page even though the app is in `poppedOutApps`.
    const app = { ...base, section: "app" as const, activeAppId: "a", poppedOutApps: ["a"], browserTabs: [{ ...tabs[0]!, appId: "a" }] };
    expect(navTab(app)).toBeUndefined();
    expect(navTab({ ...app, popoutTarget: parsePopoutKey("app:a") })?.tabId).toBe(5);
  });

  test("a Web App / Browser pop-out shows its native page before the pod is live", () => {
    const native = {} as DesktopBrowserApi;
    const base = { overlayModalCount: 0, section: "app" as const, mode: "connecting" as const };
    expect(nativeViewportHidden(base)).toBe(true);
    expect(nativeViewportHidden({ ...base, popoutTarget: parsePopoutKey("app:a"), nativeBrowser: native })).toBe(false);
    expect(nativeViewportHidden({ ...base, popoutTarget: parsePopoutKey("app:a") })).toBe(true);
    expect(nativeViewportHidden({ ...base, popoutTarget: parsePopoutKey("app:a"), nativeBrowser: native, overlayModalCount: 1 })).toBe(true);
    expect(nativeViewportHidden({ ...base, section: "board", popoutTarget: parsePopoutKey("section:board"), nativeBrowser: native })).toBe(true);
  });
});
