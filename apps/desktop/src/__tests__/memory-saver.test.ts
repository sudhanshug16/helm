import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserStorage } from "../../electron/browser-storage";
import { ChromeOverlays, type OverlayView } from "../../electron/chrome-overlay";
import { ClipCameraBubble, type BubbleWindowLike } from "../../electron/clip-camera-bubble";
import { collectProcessMemory, redactMemorySnapshot } from "../../electron/process-memory";
import type { QuitHudWindow } from "../../electron/quit-guard";
import { formatDiagnosticsBundle } from "../lib/diagnostics-bundle";
import { DEFAULT_BROWSER_PREFS } from "../lib/browser-features";
import { tabContextMenuItems } from "../lib/browser-overlays";
import { parsePopoutKey } from "../lib/popout";
import { applyEvent, snapshot, useHelmStore } from "../store/useHelmStore";
import { installMockElectron } from "./mock-electron";

installMockElectron();

const { BrowserManager } = await import("../../electron/browser-manager");
const { QuitGuardHud } = await import("../../electron/quit-guard");

function makeFakeView(url = "https://example.com", title = "Example") {
  let visible = false;
  let destroyed = false;
  let muted = false;
  let zoom = 1;
  const loadedUrls: string[] = [];
  const webContents = {
    id: Math.floor(Math.random() * 10_000) + 1,
    isDestroyed: () => destroyed,
    isFocused: () => false,
    isLoading: () => false,
    isCurrentlyAudible: () => false,
    isAudioMuted: () => muted,
    setAudioMuted: (m: boolean) => { muted = m; },
    getZoomFactor: () => zoom,
    setZoomFactor: (z: number) => { zoom = z; },
    getURL: () => url,
    getTitle: () => title,
    navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack: () => {}, goForward: () => {} },
    debugger: { isAttached: () => false, detach: () => {} },
    loadURL: async (next: string) => { url = next; loadedUrls.push(next); },
    reload: () => {},
    reloadIgnoringCache: () => {},
    stop: () => {},
    close: () => { destroyed = true; },
    focus: () => {},
    send: () => {},
    on: () => {},
    once: () => {},
    setWindowOpenHandler: () => {},
  };
  return {
    loadedUrls,
    webContents,
    getVisible: () => visible,
    setVisible: (v: boolean) => { visible = v; },
    setBounds: () => {},
    setBackgroundColor: () => {},
    isDestroyed: () => destroyed,
  };
}

function makeBrowserManagerHarness(initialNow = 1_000_000) {
  const dir = mkdtempSync(join(tmpdir(), "helm-mem-"));
  const storage = new BrowserStorage(dir);
  let clock = initialNow;
  const children: unknown[] = [];
  const mainWin = {
    isDestroyed: () => false,
    isFocused: () => true,
    isVisible: () => true,
    isMinimized: () => false,
    getContentBounds: () => ({ width: 1280, height: 800 }),
    contentView: {
      addChildView: (v: unknown) => { children.push(v); },
      removeChildView: (v: unknown) => {
        const idx = children.indexOf(v);
        if (idx >= 0) children.splice(idx, 1);
      },
    },
    webContents: { id: 1, isDestroyed: () => false, isFocused: () => true, send: () => {}, focus: () => {} },
  };
  const tabs = new Map<number, Record<string, unknown>>();
  const createdViews: ReturnType<typeof makeFakeView>[] = [];
  const driverRemoved: number[] = [];
  const extRemoved: unknown[] = [];
  const openedInputs: unknown[] = [];

  const mgr = Object.assign(Object.create(BrowserManager.prototype), {
    disposed: false,
    win: mainWin,
    opts: { now: () => clock },
    tabs,
    popouts: new Map(),
    visibleId: undefined,
    nextId: 1,
    webApps: [],
    preloadedApps: new Set<string>(),
    preloadTimers: new Set<ReturnType<typeof setTimeout>>(),
    storage,
    agentOpenedTabs: new Set<number>(),
    closedTabs: [],
    identity: { chrome: "Chrome/145", native: "Electron/45" },
    focus: {
      releaseToShell: () => {},
      focusTab: () => {},
      focusShell: () => {},
      claimForTab: () => {},
    },
    overlays: { raise: () => {}, hideAll: () => {}, slotFor: () => undefined, isVisible: () => false },
    extensions: {
      addTab: () => {},
      removeTab: (wc: unknown) => { extRemoved.push(wc); },
      selectTab: () => {},
      isLoadedExtensionUrl: (u: string) => u.startsWith("chrome-extension://"),
      list: () => [],
    },
    driver: { addTab: () => {}, removeTab: (id: number) => { driverRemoved.push(id); } },
    tray: { syncApps: () => {}, setBadge: () => {}, setFavicon: () => {} },
    icons: { prewarmApp: () => {} },
    tabFocus: { forget: () => {}, sync: () => {} },
    syncTabFocus: () => {},
    sendTabOverlay: () => {},
    changed: () => {},
    emitTabMeta: () => {},
    wire: () => {},
  });

  // Override materializeTab so tests track view creation cleanly without real Electron WebContentsView.
  mgr.materializeTab = function (tab: Record<string, unknown>) {
    if (tab.view && !(tab.view as ReturnType<typeof makeFakeView>).webContents.isDestroyed()) return tab.view;
    const info = tab.info as { url: string; title: string; loading: boolean };
    const meta = tab.meta as { sleeping?: boolean; muted: boolean; zoomFactor: number };
    const view = makeFakeView(info.url, info.title);
    createdViews.push(view);
    tab.view = view;
    meta.sleeping = false;
    info.loading = true;
    tab.lastActiveAt = clock;
    mainWin.contentView.addChildView(view);
    return view;
  };

  return {
    mgr,
    dir,
    storage,
    tabs,
    children,
    createdViews,
    driverRemoved,
    extRemoved,
    openedInputs,
    advance: (ms: number) => { clock += ms; },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("Memory Saver: lazy session restore & idle tab sleeping", () => {
  test("BrowserStorage preserves title and favicon in saved sessions and validates sleepAfterMinutes", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-storage-"));
    try {
      const storage = new BrowserStorage(dir);
      expect(storage.getPrefs()).toMatchObject({
        ...DEFAULT_BROWSER_PREFS,
        memorySaver: true,
        sleepAfterMinutes: 15,
      });
      storage.saveSession([
        { url: "https://github.com/helm", title: "Helm Repo", favIconUrl: "https://github.com/favicon.ico", pinned: true, active: false },
        { url: "https://news.ycombinator.com/", title: "Hacker News", pinned: false, active: true },
      ]);
      const reloaded = new BrowserStorage(dir);
      expect(reloaded.readSession()).toEqual([
        { url: "https://github.com/helm", title: "Helm Repo", favIconUrl: "https://github.com/favicon.ico", pinned: true, active: false },
        { url: "https://news.ycombinator.com/", title: "Hacker News", pinned: false, active: true },
      ]);
      expect(reloaded.setPrefs({ sleepAfterMinutes: 0 }).sleepAfterMinutes).toBe(15);
      expect(reloaded.setPrefs({ sleepAfterMinutes: 30 }).sleepAfterMinutes).toBe(30);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("restoreSessionIfEnabled creates lazy sleeping tabs with zero renderers until shown", () => {
    const h = makeBrowserManagerHarness();
    try {
      h.storage.saveSession([
        { url: "https://one.example/", title: "One", favIconUrl: "https://one.example/icon.png", pinned: false, active: false },
        { url: "https://two.example/", title: "Two", pinned: false, active: true },
        { url: "https://three.example/", title: "Three", pinned: true, active: false },
      ]);

      h.mgr.restoreSessionIfEnabled();

      // Zero WebContentsViews spawned at boot!
      expect(h.createdViews.length).toBe(0);
      expect(h.mgr.tabCounts()).toEqual({ total: 3, live: 0, sleeping: 3 });

      const list = h.mgr.list();
      expect(list.map((t: { title: string; active: boolean }) => [t.title, t.active])).toEqual([
        ["One", false],
        ["Two", true],
        ["Three", false],
      ]);
      const meta = h.mgr.getTabMeta();
      expect(meta[list[0].tabId].sleeping).toBe(true);
      expect(meta[list[1].tabId].sleeping).toBe(true);

      // Showing tab #2 via setBounds wakes ONLY tab #2.
      h.mgr.setBounds({ tabId: list[1].tabId, x: 0, y: 0, width: 1000, height: 700, visible: true });
      expect(h.createdViews.length).toBe(1);
      expect(h.mgr.tabCounts()).toEqual({ total: 3, live: 1, sleeping: 2 });
      expect(h.mgr.getTabMeta()[list[1].tabId].sleeping).toBe(false);
      expect(h.mgr.getTabMeta()[list[0].tabId].sleeping).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("sleepIdleTabs discards idle background tabs while sparing visible, pinned, audible, and keep-alive Web Apps", () => {
    const h = makeBrowserManagerHarness(1_000_000);
    try {
      h.mgr.webApps = [
        { id: "slack", name: "Slack", url: "https://app.slack.com", preloadOnStart: true, order: 0, createdAt: "2026-01-01T00:00:00Z" },
        { id: "linear", name: "Linear", url: "https://linear.app", preloadOnStart: false, order: 1, createdAt: "2026-01-01T00:00:00Z" },
      ];

      const visibleTab = h.mgr.openTab({ url: "https://visible.example/", activate: true }).tab;
      const idleTab = h.mgr.openTab({ url: "https://idle.example/", activate: false }).tab;
      const pinnedTab = h.mgr.openTab({ url: "https://pinned.example/", pinned: true, activate: false }).tab;
      const audibleTab = h.mgr.openTab({ url: "https://music.example/", activate: false }).tab;
      const slackMain = h.mgr.openTab({ appId: "slack", url: "https://app.slack.com", activate: false }).tab;
      const slackSub = h.mgr.openTab({ appId: "slack", url: "https://app.slack.com/thread/1", newTab: true, activate: false }).tab;
      const linearMain = h.mgr.openTab({ appId: "linear", url: "https://linear.app", activate: false }).tab;

      // Mark visibleTab on screen and audibleTab playing audio.
      h.mgr.setBounds({ tabId: visibleTab.tabId, x: 0, y: 0, width: 1000, height: 700, visible: true });
      (h.tabs.get(audibleTab.tabId)!.meta as { audible: boolean }).audible = true;

      // Not idle enough yet (5 min < 15 min default).
      h.advance(5 * 60_000);
      expect(h.mgr.sleepIdleTabs()).toEqual({ slept: 0 });

      // After 20 min idle: idleTab, slackSub (secondary sub-tab), and linearMain (non-keep-alive app) sleep.
      h.advance(15 * 60_000);
      expect(h.mgr.sleepIdleTabs()).toEqual({ slept: 3 });

      const meta = h.mgr.getTabMeta();
      expect(meta[visibleTab.tabId].sleeping).toBe(false);
      expect(meta[pinnedTab.tabId].sleeping).toBe(false);
      expect(meta[audibleTab.tabId].sleeping).toBe(false);
      expect(meta[slackMain.tabId].sleeping).toBe(false);
      expect(meta[idleTab.tabId].sleeping).toBe(true);
      expect(meta[slackSub.tabId].sleeping).toBe(true);
      expect(meta[linearMain.tabId].sleeping).toBe(true);

      // Closing a sleeping tab works cleanly without throwing.
      h.mgr.closeTab(slackSub.tabId);
      expect(h.tabs.has(slackSub.tabId)).toBe(false);

      // Navigating a sleeping tab wakes it.
      void h.mgr.navigateTab({ tabId: idleTab.tabId, url: "https://woken.example/" });
      expect(h.mgr.getTabMeta()[idleTab.tabId].sleeping).toBe(false);
      expect(h.tabs.get(idleTab.tabId)!.info).toMatchObject({ url: "https://woken.example/" });
    } finally {
      h.cleanup();
    }
  });

  test("setWebApps only preloads apps with preloadOnStart === true or showInTray === true", () => {
    const h = makeBrowserManagerHarness();
    const callbacks: Array<() => void> = [];
    const origSetTimeout = globalThis.setTimeout;
    // Capture scheduled timers and flush them after setWebApps returns.
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void) => {
      callbacks.push(fn);
      return callbacks.length as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    try {
      h.mgr.setWebApps([
        { id: "slack", name: "Slack", url: "https://app.slack.com", preloadOnStart: true, order: 0, createdAt: "2026-01-01T00:00:00Z" },
        { id: "tray", name: "Mail", url: "https://mail.example.com", showInTray: true, order: 1, createdAt: "2026-01-01T00:00:00Z" },
        { id: "implicit", name: "Docs", url: "https://docs.example.com", order: 2, createdAt: "2026-01-01T00:00:00Z" },
        { id: "explicit-off", name: "Admin", url: "https://admin.example.com", preloadOnStart: false, order: 3, createdAt: "2026-01-01T00:00:00Z" },
      ]);
      for (const fn of callbacks) fn();
      const openedAppIds = h.mgr.list().map((t: { appId?: string }) => t.appId);
      expect(openedAppIds).toEqual(["slack", "tray"]);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      h.cleanup();
    }
  });

  test("tabContextMenuItems includes Put tab to sleep when canSleep is provided", () => {
    const items = tabContextMenuItems({
      pinned: false, muted: false, url: "https://example.com/", hasOthers: true, hasRight: false, canReopen: false, canSleep: true,
    });
    const sleep = items.find((i) => i.type === "item" && i.action === "sleep");
    expect(sleep).toEqual({ type: "item", action: "sleep", label: "Put tab to sleep", enabled: true });
  });
});

describe("Idle overlay & HUD renderer reclamation", () => {
  test("ChromeOverlays destroys a hidden overlay after idleDestroyMs and cancels if re-shown", async () => {
    let closed = 0;
    let created = 0;
    const overlays = new ChromeOverlays({
      stateChannel: "s",
      idleDestroyMs: 25,
      createView: (_slot, onLoaded) => {
        created++;
        let destroyed = false;
        const view: OverlayView = {
          webContents: {
            send: () => {},
            focus: () => {},
            isFocused: () => false,
            isDestroyed: () => destroyed,
            close: () => { destroyed = true; closed++; },
          },
          setBounds: () => {},
          setVisible: () => {},
        };
        queueMicrotask(onLoaded);
        return view;
      },
      attach: () => {},
      detach: () => {},
      windowSize: () => ({ width: 1200, height: 800 }),
    });

    overlays.update({
      slot: "omnibox",
      visible: true,
      bounds: { x: 10, y: 10, width: 400, height: 200 },
      state: { kind: "omnibox", items: [], selected: 0 },
    });
    await Bun.sleep(5);
    expect(created).toBe(1);

    overlays.hide("omnibox");
    await Bun.sleep(45);
    expect(closed).toBe(1);
    expect(overlays.viewFor("omnibox")).toBeUndefined();

    // Next show creates a fresh view seamlessly.
    overlays.update({
      slot: "omnibox",
      visible: true,
      bounds: { x: 10, y: 10, width: 400, height: 200 },
      state: { kind: "omnibox", items: [], selected: 0 },
    });
    expect(created).toBe(2);
    overlays.dispose();
  });

  test("QuitGuardHud destroys its hidden window after idleDestroyMs", async () => {
    let destroyed = 0;
    const hud = new QuitGuardHud({
      anchor: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
      idleDestroyMs: 20,
      createWindow: () => {
        let isDestroyed = false;
        let visible = false;
        const win: QuitHudWindow = {
          isDestroyed: () => isDestroyed,
          isVisible: () => visible,
          setBounds: () => {},
          showInactive: () => { visible = true; },
          hide: () => { visible = false; },
          destroy: () => { isDestroyed = true; destroyed++; },
          webContents: { executeJavaScript: async () => undefined },
        };
        return { win, ready: Promise.resolve() };
      },
    });
    hud.show(undefined, 1500);
    await Bun.sleep(5);
    hud.hide();
    expect(destroyed).toBe(0);
    await Bun.sleep(40);
    expect(destroyed).toBe(1);
    hud.dispose();
  });

  test("ClipCameraBubble destroys its hidden window after idleDestroyMs", async () => {
    let destroyed = 0;
    const bubble = new ClipCameraBubble({
      platform: "darwin",
      idleDestroyMs: 20,
      getMainWindow: () => undefined,
      screen: {
        getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1200, height: 800 }, workArea: { x: 0, y: 0, width: 1200, height: 800 } }],
        getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1200, height: 800 }, workArea: { x: 0, y: 0, width: 1200, height: 800 } }),
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      },
      createWindow: (): BubbleWindowLike => {
        let isDestroyed = false;
        let visible = false;
        return {
          isDestroyed: () => isDestroyed,
          isVisible: () => visible,
          setBounds: () => {},
          setContentProtection: () => {},
          setAlwaysOnTop: () => {},
          setVisibleOnAllWorkspaces: () => {},
          setIgnoreMouseEvents: () => {},
          showInactive: () => { visible = true; },
          hide: () => { visible = false; },
          destroy: () => { isDestroyed = true; destroyed++; },
          loadURL: async () => {},
          webContents: { executeJavaScript: async () => undefined, once: () => {} },
        };
      },
    });
    bubble.show({ mode: "screen-cam", corner: "bottom-left" });
    bubble.hide();
    expect(destroyed).toBe(0);
    await Bun.sleep(40);
    expect(destroyed).toBe(1);
    bubble.dispose();
  });
});

describe("Lightweight pop-out hydration", () => {
  test("snapshot({ lightweight: true }) skips tasks, threads, runs, and memory RPCs", async () => {
    const called: string[] = [];
    const rpc = {
      call: async (method: string) => {
        called.push(method);
        if (method === "agents.list") return { roles: [], defaultRoleId: undefined };
        throw new Error(`Unexpected RPC in lightweight snapshot: ${method}`);
      },
      callSystem: async (method: string) => {
        called.push(method);
        if (method === "browser.apps.list") return { apps: [] };
        if (method === "browser.tabs.list") return { tabs: [], available: true };
        throw new Error(`Unexpected system RPC in lightweight snapshot: ${method}`);
      },
    };
    const data = await snapshot(rpc as never, new AbortController().signal, undefined, { lightweight: true });
    expect(data.tasks).toEqual([]);
    expect(called.sort()).toEqual(["agents.list", "browser.apps.list", "browser.tabs.list"]);
  });

  test("applyEvent ignores daemon task/run/message churn on browser pop-outs while the Agent Drawer is closed", () => {
    const base = useHelmStore.getState();
    const popState = { ...base, popoutTarget: parsePopoutKey("app:slack"), agentDrawerOpen: false };
    const patch = applyEvent(popState, {
      type: "event.received",
      event: {
        id: "evt_1", source: "slack", eventType: "message", summary: "hi", payload: {}, receivedAt: "2026-01-01T00:00:00Z", status: "received",
      } as never,
    });
    expect(patch).toEqual({});
  });
});

describe("Process memory diagnostics", () => {
  test("collectProcessMemory maps OS PIDs to tabs, shells, GPU, extensions, and redacts for bundles", () => {
    const snap = collectProcessMemory({
      now: () => new Date("2026-12-18T00:00:00.000Z"),
      tabCounts: { live: 2, sleeping: 8 },
      metrics: [
        { pid: 100, type: "Browser", memory: { workingSetSize: 180 * 1024 } },
        { pid: 101, type: "GPU", memory: { workingSetSize: 320 * 1024 } },
        { pid: 102, type: "Utility", serviceName: "network.mojom.NetworkService", memory: { workingSetSize: 25 * 1024 } },
        { pid: 103, type: "Tab", memory: { workingSetSize: 160 * 1024 } },
        { pid: 104, type: "Tab", memory: { workingSetSize: 240 * 1024 } },
        { pid: 105, type: "Tab", memory: { workingSetSize: 90 * 1024 } },
      ],
      webContents: [
        { pid: 103, kind: "shell", label: "Helm shell (main)", redactedLabel: "Helm shell (main)" },
        { pid: 104, kind: "tab", label: "Secret Payroll Doc", redactedLabel: "docs.example.com" },
        { pid: 105, kind: "extension", label: "Extension (uBlock Origin)", redactedLabel: "Extension (uBlock Origin)" },
      ],
    });

    expect(snap.totalMB).toBe(1015);
    expect(snap.mainMB).toBe(180);
    expect(snap.gpuMB).toBe(320);
    expect(snap.rendererMB).toBe(490);
    expect(snap.rendererCount).toBe(3);
    expect(snap.liveTabCount).toBe(2);
    expect(snap.sleepingTabCount).toBe(8);
    expect(snap.processes[0]).toMatchObject({ pid: 101, kind: "gpu", memoryMB: 320 });
    expect(snap.processes[1]).toMatchObject({ pid: 104, kind: "tab", label: "Secret Payroll Doc", redactedLabel: "docs.example.com" });

    const redacted = redactMemorySnapshot(snap);
    expect(redacted.processes[1]!.label).toBe("docs.example.com");

    const text = formatDiagnosticsBundle({
      generatedAt: "2026-12-18T00:00:00.000Z",
      renderer: [],
      desktop: {
        generatedAt: "2026-12-18T00:00:00.000Z",
        appVersion: "0.1.0",
        electronVersion: "45.6.2",
        platform: "darwin",
        arch: "arm64",
        osPermissions: null,
        memory: redacted,
        logDir: null,
        mainEntries: [],
      },
    });
    expect(text).toContain("memory: 1015 MB across 6 processes");
    expect(text).toContain("2 live / 8 sleeping tabs");
    expect(text).toContain("docs.example.com (240 MB)");
    expect(text).not.toContain("Secret Payroll Doc");
  });
});
