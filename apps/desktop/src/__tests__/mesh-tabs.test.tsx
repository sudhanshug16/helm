import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { nowIso, PodBrowserTab, type PodTabsSnapshot, type WebApp } from "@helm/protocol";
import {
  MeshTabsPanel, MeshTabsPopover, meshTabPods, openMeshPodTabs, openMeshTab, type MeshTabOpenContext,
} from "../components/MeshTabsPopover";
import { nativeViewportHidden } from "../components/NativeOverlay";
import type { DesktopBrowserApi } from "../lib/desktop-bridge";
import {
  buildMeshTabSnapshots, createMeshTabsPublisher, startMeshTabsPublishing, type MeshPublishableTab, type MeshTabsStoreState,
} from "../lib/mesh-tabs-publisher";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { BrowserView } from "../views/BrowserView";

const serverState = useHelmStore.getInitialState();
const initial: HelmState = { ...serverState };
afterEach(() => {
  Object.assign(serverState, initial);
  useHelmStore.setState(initial, true);
});
function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

const tab = (tabId: number, url: string, extra: Partial<MeshPublishableTab> = {}): MeshPublishableTab => ({ tabId, url, title: `Tab ${tabId}`, ...extra });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const slackApp: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/client", order: 0, createdAt: nowIso() };
const pod = (overrides: Partial<PodTabsSnapshot> = {}): PodTabsSnapshot => ({
  podId: "pod_laptop", podName: "Work Laptop", os: "macos", updatedAt: nowIso(),
  tabs: [
    { id: "1", url: "https://example.com/docs?q=1", title: "Example docs", active: true },
    { id: "2", url: "https://app.slack.com/client/T1/C2", title: "Slack — general", appId: "app_slack" },
  ],
  ...overrides,
} as PodTabsSnapshot);

describe("buildMeshTabSnapshots", () => {
  test("drops non-web, blank and credentialed URLs; keeps http(s) with title / appId / pinned / active", () => {
    const out = buildMeshTabSnapshots([
      tab(1, "about:blank"),
      tab(2, "file:///etc/passwd"),
      tab(3, "javascript:alert(1)"),
      tab(4, "https://user:secret@example.com/"),
      tab(5, "chrome://settings"),
      tab(6, "http://intranet.local/wiki", { title: "Wiki" }),
      tab(7, "https://app.slack.com/client", { title: "Slack", appId: "app_slack", pinned: true, active: true }),
      tab(8, "https://x.test/", { title: "y".repeat(500) }),
    ]);
    expect(out).toEqual([
      { id: "6", url: "http://intranet.local/wiki", title: "Wiki" },
      { id: "7", url: "https://app.slack.com/client", title: "Slack", appId: "app_slack", pinned: true, active: true },
      { id: "8", url: "https://x.test/", title: "y".repeat(300) },
    ]);
  });

  test("dedupes the same URL in the same place (merging flags) and caps at 100", () => {
    const out = buildMeshTabSnapshots([
      tab(1, "https://a.test/"),
      tab(2, "https://a.test/", { active: true }),
      tab(3, "https://a.test/", { appId: "app_a" }),
    ]);
    expect(out).toEqual([
      { id: "1", url: "https://a.test/", title: "Tab 1", active: true },
      { id: "3", url: "https://a.test/", title: "Tab 3", appId: "app_a" },
    ]);
    const many = buildMeshTabSnapshots(Array.from({ length: 150 }, (_, i) => tab(i, `https://site.test/${i}`)));
    expect(many).toHaveLength(100);
  });
});

describe("createMeshTabsPublisher", () => {
  test("debounces bursts into one publish of the latest snapshot", async () => {
    const calls: unknown[] = [];
    const publisher = createMeshTabsPublisher({ publish: async (input) => { calls.push(input); }, debounceMs: 20 });
    publisher.update([tab(1, "https://a.test/")]);
    publisher.update([tab(1, "https://a.test/b")]);
    publisher.update([tab(1, "https://a.test/c")]);
    expect(calls).toHaveLength(0);
    await wait(40);
    expect(calls).toEqual([{ tabs: [{ id: "1", url: "https://a.test/c", title: "Tab 1" }] }]);
    publisher.dispose();
  });

  test("skips unchanged consecutive snapshots (and changes that only touch dropped tabs)", async () => {
    const calls: unknown[] = [];
    const publisher = createMeshTabsPublisher({ publish: async (input) => { calls.push(input); }, debounceMs: 5 });
    publisher.update([tab(1, "https://a.test/")]);
    await publisher.flush();
    publisher.update([tab(1, "https://a.test/")]);
    publisher.update([tab(1, "https://a.test/"), tab(2, "about:blank")]);
    await wait(20);
    expect(calls).toHaveLength(1);
    publisher.update([tab(1, "https://a.test/"), tab(2, "https://b.test/")]);
    await publisher.flush();
    expect(calls).toHaveLength(2);
    publisher.dispose();
  });

  test("reset re-sends the latest snapshot to a newly connected pod; failures retry later", async () => {
    const calls: unknown[] = [];
    let fail = true;
    const publisher = createMeshTabsPublisher({
      publish: async (input) => { calls.push(input); if (fail) throw new Error("offline"); },
      debounceMs: 1000,
    });
    publisher.update([tab(1, "https://a.test/")]);
    await publisher.flush();
    expect(calls).toHaveLength(1);
    fail = false;
    // Same tabs again after a failure: not deduped against the failed send.
    publisher.update([tab(1, "https://a.test/")]);
    await publisher.flush();
    expect(calls).toHaveLength(2);
    // Same tabs, sent OK: nothing pending → flush is a no-op…
    publisher.update([tab(1, "https://a.test/")]);
    await publisher.flush();
    expect(calls).toHaveLength(2);
    // …until a reconnect / pod switch resets it.
    publisher.reset();
    await publisher.flush();
    expect(calls).toHaveLength(3);
    publisher.dispose();
    publisher.update([tab(2, "https://b.test/")]);
    await publisher.flush();
    expect(calls).toHaveLength(3);
  });
});

describe("startMeshTabsPublishing", () => {
  function fakeStore(patch: Partial<MeshTabsStoreState>) {
    const calls: { method: string; params: unknown }[] = [];
    let state: MeshTabsStoreState = {
      nativeBrowser: {}, browserEngine: "electron", browserTabs: [], mode: "live", session: 1,
      callSystem: async (method, params) => { calls.push({ method, params }); return { ok: true }; },
      ...patch,
    };
    const listeners = new Set<(s: MeshTabsStoreState) => void>();
    return {
      calls,
      store: { getState: () => state, subscribe: (fn: (s: MeshTabsStoreState) => void) => { listeners.add(fn); return () => listeners.delete(fn); } },
      set(next: Partial<MeshTabsStoreState>) { state = { ...state, ...next }; for (const fn of listeners) fn(state); },
    };
  }

  test("main window publishes immediately when live, debounced afterwards, and again on reconnect", async () => {
    const h = fakeStore({ browserTabs: [tab(1, "https://a.test/")] });
    const stop = startMeshTabsPublishing(h.store, { debounceMs: 10 });
    await wait(0);
    expect(h.calls).toEqual([{ method: "browser.mesh_tabs.publish", params: { tabs: [{ id: "1", url: "https://a.test/", title: "Tab 1" }] } }]);
    h.set({ browserTabs: [tab(1, "https://a.test/"), tab(2, "https://b.test/")] });
    expect(h.calls).toHaveLength(1);
    await wait(30);
    expect(h.calls).toHaveLength(2);
    h.set({ mode: "offline" });
    h.set({ browserTabs: [tab(3, "https://c.test/")] });
    await wait(30);
    expect(h.calls).toHaveLength(2);
    h.set({ mode: "live", session: 2 });
    await wait(0);
    expect(h.calls).toHaveLength(3);
    expect((h.calls[2]!.params as { tabs: { url: string }[] }).tabs.map((t) => t.url)).toEqual(["https://c.test/"]);
    stop();
  });

  test("never publishes from a pop-out window or without this device's own native tabs", async () => {
    const popout = fakeStore({ popoutTarget: { kind: "section" }, browserTabs: [tab(1, "https://a.test/")] });
    startMeshTabsPublishing(popout.store, { debounceMs: 1 })();
    const remote = fakeStore({ nativeBrowser: undefined, browserEngine: "playwright", browserTabs: [tab(1, "https://a.test/")] });
    const stop = startMeshTabsPublishing(remote.store, { debounceMs: 1 });
    await wait(10);
    expect(popout.calls).toHaveLength(0);
    expect(remote.calls).toHaveLength(0);
    stop();
  });
});

describe("opening remote tabs", () => {
  function ctx(overrides: Partial<MeshTabOpenContext> = {}) {
    const log: string[] = [];
    let next = 40;
    const c: MeshTabOpenContext = {
      webApps: [slackApp], inPopout: false,
      openBrowserTab: async (input) => {
        log.push(`open ${JSON.stringify(input)}`);
        return PodBrowserTab.parse({ tabId: next++, url: input.url ?? "", title: "", ...(input.appId && { appId: input.appId }) });
      },
      openBrowser: (tabId) => log.push(`browser ${tabId}`),
      openWebApp: (appId, tabId) => log.push(`app ${appId} ${tabId}`),
      ...overrides,
    };
    return { c, log };
  }

  test("1-click open: exact URL in the Browser, or in the matching local Web App", async () => {
    const { c, log } = ctx();
    await openMeshTab({ url: "https://example.com/docs?q=1" }, c);
    await openMeshTab({ url: "https://app.slack.com/client/T1/C2", appId: "app_slack" }, c);
    await openMeshTab({ url: "https://linear.app/x", appId: "app_unknown" }, c);
    expect(log).toEqual([
      `open ${JSON.stringify({ url: "https://example.com/docs?q=1", activate: true })}`,
      "browser 40",
      `open ${JSON.stringify({ appId: "app_slack", url: "https://app.slack.com/client/T1/C2", homeUrl: slackApp.url, newTab: true, activate: true })}`,
      "app app_slack 41",
      `open ${JSON.stringify({ url: "https://linear.app/x", activate: true })}`,
      "browser 42",
    ]);
  });

  test("refuses unsafe URLs; a pop-out keeps everything in its own Browser", async () => {
    const { c, log } = ctx({ inPopout: true });
    expect(await openMeshTab({ url: "javascript:alert(1)" }, c)).toBeUndefined();
    await openMeshTab({ url: "https://app.slack.com/client", appId: "app_slack" }, c);
    expect(log).toEqual([`open ${JSON.stringify({ url: "https://app.slack.com/client", activate: true })}`, "browser 40"]);
  });

  test("Open all opens every tab in the background without switching", async () => {
    const { c, log } = ctx();
    expect(await openMeshPodTabs(pod(), c)).toBe(2);
    expect(log).toEqual([
      `open ${JSON.stringify({ url: "https://example.com/docs?q=1", activate: false })}`,
      `open ${JSON.stringify({ appId: "app_slack", url: "https://app.slack.com/client/T1/C2", homeUrl: slackApp.url, newTab: true, activate: false })}`,
    ]);
  });
});

describe("MeshTabsPanel / MeshTabsPopover", () => {
  const noop = () => {};
  const panel = (load: Parameters<typeof MeshTabsPanel>[0]["load"]) => renderToStaticMarkup(
    <MeshTabsPanel load={load} webApps={[slackApp]} onOpenTab={noop} onOpenAll={noop} onRefresh={noop} />);

  test("renders remote pods with their tabs, Site pills and Open all", () => {
    const html = panel({ status: "ready", pods: [pod(), pod({ podId: "pod_empty", podName: "Empty", tabs: [] })] });
    expect(html).toContain('data-mesh-pod="pod_laptop"');
    expect(html).not.toContain('data-mesh-pod="pod_empty"');
    expect(html).toContain("Work Laptop");
    expect(html).toContain("macOS");
    expect(html).toContain("2 tabs");
    expect(html).toContain('data-mesh-open-all="pod_laptop"');
    expect(html).toContain('data-mesh-tab="https://example.com/docs?q=1"');
    expect(html).toContain("Example docs");
    expect(html).toContain('data-mesh-tab-app="app_slack"');
  });

  test("loading / error / empty states", () => {
    expect(panel({ status: "loading" })).toContain('data-mesh-tabs-state="loading"');
    const error = panel({ status: "error", message: "pod offline" });
    expect(error).toContain('data-mesh-tabs-state="error"');
    expect(error).toContain("pod offline");
    expect(panel({ status: "ready", pods: [] })).toContain("No open tabs shared from other pods in your mesh yet");
  });

  test("meshTabPods sorts newest first and hides pods with no openable tabs", () => {
    const pods = meshTabPods([
      pod({ podId: "pod_old", updatedAt: "2026-01-01T00:00:00.000Z" }),
      pod({ podId: "pod_new", updatedAt: "2026-06-01T00:00:00.000Z" }),
      pod({ podId: "pod_bad", tabs: [{ id: "1", url: "file:///x", title: "" }] }),
    ]);
    expect(pods.map((p) => p.podId)).toEqual(["pod_new", "pod_old"]);
  });

  test("popover renders closed by default and open with the loading list", () => {
    const closed = renderToStaticMarkup(<MeshTabsPopover />);
    expect(closed).toContain('title="Open tabs from other devices"');
    expect(closed).not.toContain("data-mesh-tabs-popover");
    const open = renderToStaticMarkup(<MeshTabsPopover initialOpen />);
    expect(open).toContain("data-mesh-tabs-popover");
    expect(open).toContain('data-mesh-tabs-state="loading"');
  });

  test("registers a shell overlay while open so native tab views yield to the popover", () => {
    const source = readFileSync(join(import.meta.dir, "../components/MeshTabsPopover.tsx"), "utf8");
    const component = source.slice(source.indexOf("export function MeshTabsPopover("));
    expect(component).toContain("useOverlayModal(open);");
    // That overlay count is exactly what hides native `WebContentsView`s.
    const base = { section: "browser" as const, mode: "live" as const };
    expect(nativeViewportHidden({ ...base, overlayModalCount: 0 })).toBe(false);
    expect(nativeViewportHidden({ ...base, overlayModalCount: 1 })).toBe(true);
  });

  test("BrowserView shows the button in the Browser toolbar and on the start page header", () => {
    const native = { setBounds() {}, openDevTools: async () => {} } as unknown as DesktopBrowserApi;
    renderState({
      mode: "live", section: "browser", nativeBrowser: native, activeBrowserTabId: 5,
      browserTabs: [PodBrowserTab.parse({ tabId: 5, url: "https://example.com/", title: "Example", active: true })],
    });
    const view = renderToStaticMarkup(<BrowserView />);
    const header = view.slice(view.indexOf("<header"), view.indexOf("</header>"));
    expect(header).toContain("data-mesh-tabs-button");
    renderState({ browserTabs: [], activeBrowserTabId: undefined });
    const empty = renderToStaticMarkup(<BrowserView />);
    expect(empty).toMatch(/data-browser-chrome="empty"[\s\S]*data-mesh-tabs-button/);
  });
});
