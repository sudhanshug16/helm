import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserStorage } from "../../electron/browser-storage";
import { ChromeOverlays, type OverlayView } from "../../electron/chrome-overlay";
import { ClipCameraBubble, type BubbleWindowLike } from "../../electron/clip-camera-bubble";
import { collectProcessMemory, redactMemorySnapshot } from "../../electron/process-memory";
import type { QuitHudWindow } from "../../electron/quit-guard";
import {
  applyWebLifecycleState,
  buildCaptureTabStateScript,
  buildRestoreTabStateScript,
  normalizeSnapshotUrl,
  parseTabStateSnapshot,
  type TabLifecycleDebugger,
} from "../../electron/tab-lifecycle";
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
  let debuggerAttached = false;
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const executedScripts: string[] = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let capturePayload: unknown = null;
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
    debugger: {
      isAttached: () => debuggerAttached,
      attach: () => { debuggerAttached = true; },
      detach: () => { debuggerAttached = false; },
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ method, params });
        return {};
      },
    },
    executeJavaScript: async (script: string) => {
      executedScripts.push(script);
      return script.includes("SENSITIVE_RE") && script.includes("window.scrollX") ? capturePayload : true;
    },
    loadURL: async (next: string) => { url = next; },
    reload: () => {},
    reloadIgnoringCache: () => {},
    stop: () => {},
    close: () => { destroyed = true; },
    focus: () => {},
    send: () => {},
    on: (event: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    once: () => {},
    setWindowOpenHandler: () => {},
  };
  return {
    webContents,
    cdpCalls,
    executedScripts,
    setCapturePayload: (payload: unknown) => { capturePayload = payload; },
    emit: (event: string, ...args: unknown[]) => {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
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
      removeTab: () => {},
      selectTab: () => {},
      isLoadedExtensionUrl: (u: string) => u.startsWith("chrome-extension://"),
      list: () => [],
    },
    driver: { addTab: () => {}, removeTab: () => {} },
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
    const meta = tab.meta as { sleeping?: boolean; frozen?: boolean; muted: boolean; zoomFactor: number };
    const view = makeFakeView(info.url, info.title);
    createdViews.push(view);
    tab.view = view;
    meta.sleeping = false;
    meta.frozen = false;
    tab.lifecycleSeq = ((tab.lifecycleSeq as number | undefined) ?? 0) + 1;
    info.loading = true;
    tab.lastActiveAt = clock;
    mainWin.contentView.addChildView(view);
    return view;
  };

  return {
    mgr,
    storage,
    tabs,
    createdViews,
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
      expect(reloaded.setPrefs({ freezeAfterMinutes: -5 }).freezeAfterMinutes).toBe(5);
      expect(reloaded.setPrefs({ freezeAfterMinutes: 0 }).freezeAfterMinutes).toBe(0);
      expect(reloaded.setPrefs({ freezeAfterMinutes: 10 }).freezeAfterMinutes).toBe(10);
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
      expect(h.mgr.tabCounts()).toEqual({ total: 3, live: 0, frozen: 0, sleeping: 3 });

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
      expect(h.mgr.tabCounts()).toEqual({ total: 3, live: 1, frozen: 0, sleeping: 2 });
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

      // After 5 min idle: Stage 1 freezes eligible background tabs (not yet sleeping!).
      h.advance(5 * 60_000);
      expect(h.mgr.sleepIdleTabs()).toEqual({ slept: 0, frozen: 3 });
      expect(h.mgr.tabCounts()).toMatchObject({ total: 7, live: 7, frozen: 3, sleeping: 0 });
      const frozenMeta = h.mgr.getTabMeta();
      expect(frozenMeta[visibleTab.tabId].frozen).toBe(false);
      expect(frozenMeta[pinnedTab.tabId].frozen).toBe(false);
      expect(frozenMeta[audibleTab.tabId].frozen).toBe(false);
      expect(frozenMeta[slackMain.tabId].frozen).toBe(false);
      expect(frozenMeta[idleTab.tabId].frozen).toBe(true);
      expect(frozenMeta[slackSub.tabId].frozen).toBe(true);
      expect(frozenMeta[linearMain.tabId].frozen).toBe(true);

      // After 20 min total idle: Stage 2 discards those frozen background tabs to reclaim RAM.
      h.advance(15 * 60_000);
      expect(h.mgr.sleepIdleTabs()).toEqual({ slept: 3, frozen: 0 });

      const meta = h.mgr.getTabMeta();
      expect(meta[visibleTab.tabId].sleeping).toBe(false);
      expect(meta[pinnedTab.tabId].sleeping).toBe(false);
      expect(meta[audibleTab.tabId].sleeping).toBe(false);
      expect(meta[slackMain.tabId].sleeping).toBe(false);
      expect(meta[idleTab.tabId].sleeping).toBe(true);
      expect(meta[idleTab.tabId].frozen).toBe(false);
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

  test("Stage 1 freeze sends CDP Page.setWebLifecycleState('frozen'), captures state, and resumes cleanly on show/pin/navigate", async () => {
    const h = makeBrowserManagerHarness(2_000_000);
    try {
      const a = h.mgr.openTab({ url: "https://github.com/noscrubs/helm/pull/42", activate: true }).tab;
      const b = h.mgr.openTab({ url: "https://linear.app/issue/ENG-1", activate: false }).tab;
      const viewA = h.tabs.get(a.tabId)!.view as ReturnType<typeof makeFakeView>;
      const viewB = h.tabs.get(b.tabId)!.view as ReturnType<typeof makeFakeView>;

      viewA.setCapturePayload({
        url: "https://github.com/noscrubs/helm/pull/42",
        scrollX: 0,
        scrollY: 1420,
        scrollers: [{ selector: "main", index: 0, scrollTop: 300, scrollLeft: 0 }],
        drafts: [{ tag: "textarea", id: "new_comment_field", index: 0, value: "LGTM, ship it!" }],
      });

      // Show A, then switch to B -> hiding A captures its scroll & draft immediately while live.
      h.mgr.setBounds({ tabId: a.tabId, x: 0, y: 0, width: 1000, height: 700, visible: true });
      h.mgr.setBounds({ tabId: b.tabId, x: 0, y: 0, width: 1000, height: 700, visible: true });
      await Bun.sleep(10);
      expect(h.tabs.get(a.tabId)!.savedState).toMatchObject({
        url: "https://github.com/noscrubs/helm/pull/42",
        scrollY: 1420,
        drafts: [{ tag: "textarea", id: "new_comment_field", value: "LGTM, ship it!" }],
      });

      // Idle 6 min -> A freezes via CDP and detaches cleanly afterwards.
      h.advance(6 * 60_000);
      expect(h.mgr.sleepIdleTabs()).toEqual({ slept: 0, frozen: 1 });
      await Bun.sleep(10);
      expect(viewA.cdpCalls).toContainEqual({ method: "Page.setWebLifecycleState", params: { state: "frozen" } });
      expect(viewA.webContents.debugger.isAttached()).toBe(false);

      // Showing A again unfreezes instantly via CDP 'active' (no reload!).
      h.mgr.setBounds({ tabId: a.tabId, x: 0, y: 0, width: 1000, height: 700, visible: true });
      await Bun.sleep(10);
      expect(h.mgr.getTabMeta()[a.tabId].frozen).toBe(false);
      expect(viewA.cdpCalls).toContainEqual({ method: "Page.setWebLifecycleState", params: { state: "active" } });

      // Switch back to B, freeze A, then pin A -> pinning unfreezes it immediately.
      h.mgr.setBounds({ tabId: b.tabId, x: 0, y: 0, width: 1000, height: 700, visible: true });
      h.advance(6 * 60_000);
      expect(h.mgr.sleepIdleTabs()).toEqual({ slept: 0, frozen: 1 });
      expect(h.mgr.getTabMeta()[a.tabId].frozen).toBe(true);
      h.mgr.updateTab({ tabId: a.tabId, pinned: true });
      expect(h.mgr.getTabMeta()[a.tabId].frozen).toBe(false);

      // Unpin A, freeze A, then escalate to Stage 2 sleep -> savedState survives into sleep and restores on wake!
      h.mgr.updateTab({ tabId: a.tabId, pinned: false });
      h.advance(6 * 60_000);
      expect(h.mgr.sleepIdleTabs()).toEqual({ slept: 0, frozen: 1 });
      h.advance(10 * 60_000);
      expect(h.mgr.sleepIdleTabs()).toEqual({ slept: 1, frozen: 0 });
      expect(h.mgr.getTabMeta()[a.tabId].sleeping).toBe(true);
      expect(h.tabs.get(a.tabId)!.savedState).toMatchObject({ scrollY: 1420 });

      // Wake A and simulate did-finish-load -> restore script runs with saved scroll & draft, then consumes snapshot.
      h.mgr.setBounds({ tabId: a.tabId, x: 0, y: 0, width: 1000, height: 700, visible: true });
      const wokenView = h.tabs.get(a.tabId)!.view as ReturnType<typeof makeFakeView>;
      (h.mgr as unknown as { restoreSavedTabState(tab: unknown): void }).restoreSavedTabState(h.tabs.get(a.tabId));
      expect(wokenView.executedScripts.some((s) => s.includes("1420") && s.includes("LGTM, ship it!"))).toBe(true);
      expect(h.tabs.get(a.tabId)!.savedState).toBeUndefined();

      // Navigating a sleeping tab to a DIFFERENT URL drops any stale snapshot so it never restores onto the wrong page.
      h.mgr.setBounds({ tabId: b.tabId, x: 0, y: 0, width: 1000, height: 700, visible: true });
      viewB.setCapturePayload(null);
      await h.mgr.sleepTabAsync(a.tabId, { force: true });
      h.tabs.get(a.tabId)!.savedState = {
        url: "https://github.com/noscrubs/helm/pull/42",
        capturedAt: 2_000_000,
        scrollX: 0,
        scrollY: 999,
        scrollers: [],
        drafts: [],
      };
      await h.mgr.navigateTab({ tabId: a.tabId, url: "https://other.example/page" });
      expect(h.tabs.get(a.tabId)!.savedState).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });
});

describe("Tab lifecycle snapshot security & DOM restore", () => {
  test("parseTabStateSnapshot excludes sensitive fields and enforces URL matching", () => {
    expect(normalizeSnapshotUrl("https://github.com/a/b?x=1#diff")).toBe("https://github.com/a/b?x=1");
    expect(normalizeSnapshotUrl("chrome-extension://abc/page.html")).toBe("");

    const parsed = parseTabStateSnapshot({
      url: "https://app.example.com/form#top",
      scrollX: 12,
      scrollY: 480,
      scrollers: [{ selector: "#feed", index: 0, scrollTop: 220, scrollLeft: 0 }],
      drafts: [
        { tag: "input", inputType: "password", id: "pw", index: 0, value: "supersecret" },
        { tag: "input", inputType: "text", name: "otp_code", index: 1, value: "123456" },
        { tag: "input", inputType: "text", name: "card_number", index: 2, value: "4111" },
        { tag: "input", inputType: "hidden", name: "csrf", index: 3, value: "tok" },
        { tag: "textarea", id: "comment", index: 0, value: "Draft reply text" },
      ],
    }, "https://app.example.com/form");

    expect(parsed).toEqual({
      url: "https://app.example.com/form",
      capturedAt: expect.any(Number),
      scrollX: 12,
      scrollY: 480,
      scrollers: [{ selector: "#feed", index: 0, scrollTop: 220, scrollLeft: 0 }],
      drafts: [{ tag: "textarea", id: "comment", index: 0, value: "Draft reply text" }],
    });

    // URL mismatch is rejected.
    expect(parseTabStateSnapshot({ url: "https://other.example.com/", scrollY: 100 }, "https://app.example.com/")).toBeUndefined();
  });

  test("applyWebLifecycleState preserves pre-existing debugger attachments (e.g. Playwright)", async () => {
    let attached = true;
    let detached = false;
    const cmds: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const dbg: TabLifecycleDebugger = {
      isAttached: () => attached,
      attach: () => { attached = true; },
      detach: () => { attached = false; detached = true; },
      sendCommand: async (method, params) => { cmds.push({ method, params }); return {}; },
    };

    expect(await applyWebLifecycleState(dbg, "frozen")).toBe(true);
    expect(cmds).toEqual([{ method: "Page.setWebLifecycleState", params: { state: "frozen" } }]);
    expect(detached).toBe(false);
    expect(attached).toBe(true);

    // When NOT pre-attached, attaches and detaches cleanly after sending.
    attached = false;
    expect(await applyWebLifecycleState(dbg, "active")).toBe(true);
    expect(detached).toBe(true);
    expect(attached).toBe(false);
  });

  test("capture & restore scripts round-trip dirty form drafts while skipping passwords and server-filled fields", async () => {
    const { Window } = await import("happy-dom");
    const win = new Window({ url: "https://example.com/pr/1" });
    const origDoc = globalThis.document;
    const origWin = globalThis.window;
    const origLoc = globalThis.location;
    const origCSS = (globalThis as unknown as { CSS?: unknown }).CSS;
    const origInput = globalThis.HTMLInputElement;
    const origTextarea = globalThis.HTMLTextAreaElement;
    const origEvent = globalThis.Event;
    Object.assign(globalThis, {
      document: win.document,
      window: win,
      location: win.location,
      CSS: { escape: (s: string) => s },
      HTMLInputElement: win.HTMLInputElement,
      HTMLTextAreaElement: win.HTMLTextAreaElement,
      Event: win.Event,
    });
    try {
      win.document.body.innerHTML = `
        <input id="title" type="text" value="" />
        <input id="pw" type="password" value="" />
        <input id="otp" type="text" autocomplete="one-time-code" value="" />
        <textarea id="body"></textarea>
        <input id="agree" type="checkbox" />
      `;
      const title = win.document.getElementById("title") as unknown as HTMLInputElement;
      const pw = win.document.getElementById("pw") as unknown as HTMLInputElement;
      const otp = win.document.getElementById("otp") as unknown as HTMLInputElement;
      const body = win.document.getElementById("body") as unknown as HTMLTextAreaElement;
      const agree = win.document.getElementById("agree") as unknown as HTMLInputElement;

      title.value = "Fix tab freeze";
      pw.value = "never-capture-me";
      otp.value = "999888";
      body.value = "Detailed review notes";
      agree.checked = true;

      const raw = (0, eval)(buildCaptureTabStateScript()) as unknown;
      const snap = parseTabStateSnapshot(raw, "https://example.com/pr/1");
      expect(snap).toBeDefined();
      expect(snap!.drafts.map((d) => d.id)).toEqual(["title", "body", "agree"]);

      // Simulate fresh reload of the same page (with empty fields, except title pre-populated by server!).
      win.document.body.innerHTML = `
        <input id="title" type="text" value="" />
        <input id="pw" type="password" value="" />
        <textarea id="body"></textarea>
        <input id="agree" type="checkbox" />
      `;
      const freshTitle = win.document.getElementById("title") as unknown as HTMLInputElement;
      const freshBody = win.document.getElementById("body") as unknown as HTMLTextAreaElement;
      const freshAgree = win.document.getElementById("agree") as unknown as HTMLInputElement;
      let bodyInputs = 0;
      freshBody.addEventListener("input", () => { bodyInputs++; });

      expect((0, eval)(buildRestoreTabStateScript(snap!))).toBe(true);
      expect(freshTitle.value).toBe("Fix tab freeze");
      expect(freshBody.value).toBe("Detailed review notes");
      expect(freshAgree.checked).toBe(true);
      expect(bodyInputs).toBe(1);
    } finally {
      Object.assign(globalThis, {
        document: origDoc,
        window: origWin,
        location: origLoc,
        CSS: origCSS,
        HTMLInputElement: origInput,
        HTMLTextAreaElement: origTextarea,
        Event: origEvent,
      });
      await win.close();
    }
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
    const { data } = await snapshot(rpc as never, new AbortController().signal, undefined, { lightweight: true });
    expect(data.tasks).toEqual([]);
    expect(called.sort()).toEqual(["agents.list", "browser.apps.list", "browser.tabs.list"]);
  });

  test("applyEvent ignores daemon task/run/message churn on browser pop-outs while the Agent Drawer is closed", () => {
    const base = useHelmStore.getState();
    const popState = { ...base, popoutTarget: parsePopoutKey("app:slack") };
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
      tabCounts: { live: 2, frozen: 1, sleeping: 8 },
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
    expect(snap.frozenTabCount).toBe(1);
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
    expect(text).toContain("2 live (1 paused) / 8 sleeping tabs");
    expect(text).toContain("docs.example.com (240 MB)");
    expect(text).not.toContain("Secret Payroll Doc");
  });
});
