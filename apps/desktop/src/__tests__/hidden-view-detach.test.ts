import { beforeAll, describe, expect, test } from "bun:test";
import { ChromeOverlays, type OverlayView } from "../../electron/chrome-overlay";
import { FocusController } from "../../electron/focus-controller";
import type { OverlayRect, OverlaySlot } from "../lib/browser-overlays";
import { installMockElectron } from "./mock-electron";

/**
 * Regression suite for the hidden-view accessibility leak:
 * Only currently visible `WebContentsView`s may stay attached to `window.contentView`.
 * Detaching hidden views removes their native `AXWebArea` subtrees from macOS's `AXUIElement` tree
 * (preventing background tabs like Slack / Google Cloud API keys from leaking into accessibility readers
 * or window captures) while keeping their `WebContents` alive in the background.
 */

type FocusTarget = number | "shell" | "nobody";

function fakeWindow(name: string, opts: { focusStealOnAttach?: boolean; onAttach?: (view: FakeTabView) => void } = {}) {
  const children: FakeTabView[] = [];
  const state = { name, destroyed: false, focused: true, visible: true, minimized: false, focus: "shell" as FocusTarget, addCalls: 0, removeCalls: 0 };
  const win = {
    state,
    children,
    contentView: {
      addChildView: (view: FakeTabView) => {
        state.addCalls++;
        const idx = children.indexOf(view);
        if (idx >= 0) children.splice(idx, 1);
        children.push(view);
        if (opts.focusStealOnAttach) {
          state.focus = view.tabId;
          opts.onAttach?.(view);
        }
      },
      removeChildView: (view: FakeTabView) => {
        state.removeCalls++;
        const idx = children.indexOf(view);
        if (idx >= 0) children.splice(idx, 1);
        if (state.focus === view.tabId) state.focus = "nobody";
      },
    },
    webContents: {
      id: Math.floor(Math.random() * 10_000) + 100,
      send: () => {},
      on: () => {},
      removeListener: () => {},
      isDestroyed: () => state.destroyed,
      isFocused: () => state.focus === "shell",
      focus: () => { state.focus = "shell"; },
    },
    on: () => {},
    removeListener: () => {},
    isDestroyed: () => state.destroyed,
    isFocused: () => state.focused && !state.destroyed,
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    getContentBounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    getContentSize: () => [1280, 800],
    close: () => { state.destroyed = true; },
    destroy: () => { state.destroyed = true; },
  };
  return win;
}
type FakeWindow = ReturnType<typeof fakeWindow>;

interface FakeTabView {
  tabId: number;
  setVisible(next: boolean): void;
  getVisible(): boolean;
  setBounds(rect: { x: number; y: number; width: number; height: number }): void;
  getBounds(): { x: number; y: number; width: number; height: number };
  webContents: {
    isDestroyed(): boolean;
    isFocused(): boolean;
    focus(): void;
    close(): void;
    send(): void;
    debugger: { isAttached(): boolean };
  };
}

function makeTab(tabId: number, hostWindowOf: (tabId: number) => FakeWindow, opts: { appId?: string; url?: string } = {}) {
  let visible = false;
  let destroyed = false;
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  const view: FakeTabView = {
    tabId,
    setVisible: (next) => { visible = next; },
    getVisible: () => visible,
    setBounds: (next) => { bounds = next; },
    getBounds: () => bounds,
    webContents: {
      isDestroyed: () => destroyed,
      isFocused: () => hostWindowOf(tabId).state.focus === tabId,
      focus: () => { hostWindowOf(tabId).state.focus = tabId; },
      close: () => { destroyed = true; },
      send: () => {},
      debugger: { isAttached: () => false },
    },
  };
  return {
    info: {
      tabId,
      url: opts.url ?? `https://tab${tabId}.example/`,
      title: `Tab ${tabId}`,
      pinned: false,
      active: false,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      paused: false,
      agentActive: false,
      ...(opts.appId && { appId: opts.appId }),
    },
    meta: { zoomFactor: 1, audible: false, muted: false, sleeping: false, frozen: false },
    lastActiveAt: 0,
    generation: 0,
    view,
  };
}

describe("Hidden WebContentsView detachment invariant (main, split, pop-out & overlays)", () => {
  installMockElectron();
  let proto: Record<string, (...args: never[]) => unknown>;
  beforeAll(async () => {
    proto = (await import("../../electron/browser-manager")).BrowserManager.prototype as unknown as typeof proto;
  });

  function harness(
    specs: Array<{ tabId: number; appId?: string; url?: string }>,
    opts: { focusStealOnAttach?: boolean } = {},
  ) {
    const popouts = new Map<string, Record<string, unknown>>();
    const overlaysRaised: string[] = [];
    const tabFocusedEvents: number[] = [];
    const tabs = new Map<number, ReturnType<typeof makeTab>>();

    let mgr!: Record<string, unknown> & {
      visibleId?: number;
      setBounds(bounds: Record<string, unknown>, sender?: unknown): void;
      popOutTarget(key: string): { poppedOut: string[] };
      closeTab(tabId: number): unknown;
      onTabFocus(tab: unknown): void;
      focus: FocusController;
    };

    const main = fakeWindow("main", {
      focusStealOnAttach: opts.focusStealOnAttach,
      onAttach: (view) => {
        const tab = tabs.get(view.tabId);
        if (tab) mgr.onTabFocus(tab);
      },
    });
    main.webContents.send = ((channel: string, payload: { tabId?: number }) => {
      if (channel === "helm-browser-tab-focused" && typeof payload?.tabId === "number") {
        tabFocusedEvents.push(payload.tabId);
      }
    }) as typeof main.webContents.send;

    const hostWindowOf = (tabId: number): FakeWindow => {
      const tab = tabs.get(tabId);
      const key = tab?.info.appId ? `app:${tab.info.appId}` : "section:browser";
      return (popouts.get(key)?.window as FakeWindow | undefined) ?? main;
    };

    for (const spec of specs) {
      tabs.set(spec.tabId, makeTab(spec.tabId, hostWindowOf, spec));
    }

    const focus = new FocusController({
      isWindowFocused: () => main.isFocused(),
      isShellFocused: () => main.webContents.isFocused(),
      visibleTab: () => {
        const t = mgr.visibleId !== undefined ? tabs.get(mgr.visibleId) : undefined;
        return t?.view.webContents;
      },
      focusShell: () => main.webContents.focus(),
    });

    mgr = Object.assign(Object.create(proto), {
      disposed: false,
      win: main,
      tabs,
      popouts,
      visibleId: undefined,
      webApps: [
        { id: "app_admin", name: "Admin", url: "https://admin.example/" },
        { id: "app_slack", name: "Slack", url: "https://slack.example/" },
      ],
      opts: {},
      focus,
      overlays: { raise: () => overlaysRaised.push("main"), hideAll: () => {}, dispose: () => {}, slotFor: () => undefined },
      createOverlays: () => ({ raise: () => overlaysRaised.push("pop"), hideAll: () => {}, dispose: () => {}, slotFor: () => undefined }),
      extensions: { moveTabToWindow: () => {}, removeTab: () => {}, selectTab: () => {}, addTab: () => {} },
      tray: { refreshAppMenu: () => {} },
      driver: { removeTab: () => {} },
      tabFocus: { forget: () => {}, sync: () => {} },
      agentOpenedTabs: new Set(),
      closedTabs: [],
      activate: () => {},
      syncTabFocus: () => {},
      syncTabFocusAfterActivation: () => {},
      sendTabOverlay: () => {},
      changed: () => {},
      emitTabMeta: () => {},
      emitPopoutChanged: () => {},
      list: () => [...tabs.values()].map((t) => t.info),
      now: () => 10_000,
    });

    return { mgr, main, tabs, popouts, overlaysRaised, tabFocusedEvents, tab: (id: number) => tabs.get(id)! };
  }

  test("only the currently visible tab is attached to contentView; switching or hiding detaches every background tab", () => {
    const h = harness([
      { tabId: 1, appId: "app_admin", url: "https://admin.example/llm-costs" },
      { tabId: 2, appId: "app_slack", url: "https://slack.example/alerts" },
      { tabId: 3, url: "https://console.cloud.google.com/apis/credentials" },
      { tabId: 4, url: "https://godaddy.com/" },
    ]);

    // Before anything is shown, zero background tabs are attached.
    expect(h.main.children).toEqual([]);

    // Show Admin (tab 1): ONLY Admin is attached, overlays raised above it.
    h.mgr.setBounds({ tabId: 1, x: 228, y: 38, width: 1052, height: 762, visible: true });
    expect(h.main.children).toEqual([h.tab(1).view]);
    expect(h.tab(1).view.getVisible()).toBe(true);
    expect(h.overlaysRaised).toEqual(["main"]);

    // Resizing the visible tab updates bounds without re-attaching or re-raising overlays.
    const addsBeforeResize = h.main.state.addCalls;
    h.mgr.setBounds({ tabId: 1, x: 240, y: 38, width: 1040, height: 762, visible: true });
    expect(h.main.state.addCalls).toBe(addsBeforeResize);
    expect(h.overlaysRaised).toEqual(["main"]);

    // Switch to Google Cloud (tab 3): tab 1 is detached & hidden; ONLY tab 3 is attached.
    h.mgr.setBounds({ tabId: 3, x: 240, y: 38, width: 1040, height: 762, visible: true });
    expect(h.main.children).toEqual([h.tab(3).view]);
    expect(h.tab(1).view.getVisible()).toBe(false);
    expect(h.tab(3).view.getVisible()).toBe(true);
    expect(h.overlaysRaised).toEqual(["main", "main"]);

    // Switch to a shell view (Board / Agents / modal): ZERO tab views remain attached.
    h.mgr.setBounds({ visible: false, x: 0, y: 0, width: 0, height: 0 });
    expect(h.main.children).toEqual([]);
    expect(h.tab(3).view.getVisible()).toBe(false);
    // Underlying WebContents stay alive (not destroyed).
    expect([1, 2, 3, 4].every((id) => !h.tab(id).view.webContents.isDestroyed())).toBe(true);
  });

  test("Split Tabs attach BOTH visible panes, keep all other tabs detached, and detach the closed pane on unsplit", () => {
    const h = harness([
      { tabId: 1, url: "https://github.com/pr/1" },
      { tabId: 2, url: "https://console.cloud.google.com/secret" },
      { tabId: 3, url: "https://linear.app/issue/1" },
    ]);

    h.mgr.setBounds({ tabId: 1, paneId: "left", active: true, x: 228, y: 38, width: 520, height: 762, visible: true });
    h.mgr.setBounds({ tabId: 3, paneId: "right", active: false, x: 752, y: 38, width: 520, height: 762, visible: true });
    expect(h.main.children).toEqual([h.tab(1).view, h.tab(3).view]);
    expect(h.main.children).not.toContain(h.tab(2).view);

    // Returning to single-pane ("main") for tab 1 detaches tab 3 immediately.
    h.mgr.setBounds({ tabId: 1, x: 228, y: 38, width: 1052, height: 762, visible: true });
    expect(h.main.children).toEqual([h.tab(1).view]);
    expect(h.tab(3).view.getVisible()).toBe(false);
  });

  test("synthetic focus fired by Electron inside addChildView never steals focus from Address Bar or an active Split pane", () => {
    const h = harness(
      [
        { tabId: 1, url: "https://docs.example/" },
        { tabId: 2, url: "https://api.example/" },
        { tabId: 3, appId: "app_slack", url: "https://slack.example/" },
      ],
      { focusStealOnAttach: true },
    );

    // 1. Showing a regular Browser tab while shell holds focus: addChildView steals focus transiently,
    //    `onTabFocus` ignores the synthetic attach focus, and `setBounds` hands focus back to the shell.
    h.main.state.focus = "shell";
    h.mgr.setBounds({ tabId: 1, x: 228, y: 38, width: 1052, height: 762, visible: true });
    expect(h.main.state.focus).toBe("shell");
    expect(h.tabFocusedEvents).toEqual([]);

    // 2. User clicks inside left split pane (tab 1); mounting an inactive right pane (tab 2) must keep focus on tab 1.
    h.mgr.setBounds({ tabId: 1, paneId: "left", active: true, x: 228, y: 38, width: 520, height: 762, visible: true });
    h.main.state.focus = 1;
    h.mgr.onTabFocus(h.tab(1));
    expect(h.mgr.focus.focusOwner).toBe("tab");
    h.tabFocusedEvents.length = 0;

    h.mgr.setBounds({ tabId: 2, paneId: "right", active: false, x: 752, y: 38, width: 520, height: 762, visible: true });
    expect(h.main.state.focus).toBe(1);
    expect(h.mgr.visibleId).toBe(1);
    expect(h.tabFocusedEvents).toEqual([]);

    // 3. Showing a Web App (Slack) still hands keyboard focus to the Web App as intended.
    h.mgr.setBounds({ tabId: 3, x: 228, y: 38, width: 1052, height: 762, visible: true });
    expect(h.main.state.focus).toBe(3);
  });

  test("bare pop-out windows attach ONLY their single visible tab and detach background siblings", () => {
    const h = harness([
      { tabId: 1, appId: "app_slack" },
      { tabId: 2, appId: "app_slack" },
      { tabId: 3, url: "https://regular.example/" },
    ]);
    // Override `createPopoutWindow` omitted => bare pop-out; supply a fake window via `layoutBarePopout`.
    const bareWin = fakeWindow("pop-bare");
    const host = {
      key: "app:app_slack",
      target: { kind: "app", appId: "app_slack", key: "app:app_slack" },
      bare: true,
      window: bareWin,
      visibleId: 2,
      visiblePanes: new Map(),
      overlays: { raise: () => h.overlaysRaised.push("bare") },
      focus: h.mgr.focus,
      focusShellContents: () => {},
      dispose: () => {},
    };
    h.popouts.set("app:app_slack", host);

    // Pre-attach tab 1 to ensure layoutBarePopout actively detaches it.
    bareWin.contentView.addChildView(h.tab(1).view);
    h.tab(1).view.setVisible(true);

    (proto.layoutBarePopout as (this: unknown, host: unknown, focusPage?: boolean) => void).call(h.mgr, host, true);
    expect(bareWin.children).toEqual([h.tab(2).view]);
    expect(h.tab(1).view.getVisible()).toBe(false);
    expect(h.tab(2).view.getVisible()).toBe(true);
    expect(h.overlaysRaised).toContain("bare");
  });

  test("ChromeOverlays detaches hidden overlays immediately on hide() and re-attaches cleanly on re-show", () => {
    const attached: OverlayView[] = [];
    const loaders = new Map<OverlaySlot, () => void>();
    const views = new Map<OverlaySlot, OverlayView>();
    const overlays = new ChromeOverlays({
      stateChannel: "s",
      createView: (slot, onLoaded) => {
        const view: OverlayView = {
          webContents: { send: () => {}, focus: () => {}, isFocused: () => false, isDestroyed: () => false, close: () => {} },
          setBounds: (_rect: OverlayRect) => {},
          setVisible: () => {},
        };
        views.set(slot, view);
        loaders.set(slot, onLoaded);
        return view;
      },
      attach: (view) => {
        const idx = attached.indexOf(view);
        if (idx >= 0) attached.splice(idx, 1);
        attached.push(view);
      },
      detach: (view) => {
        const idx = attached.indexOf(view);
        if (idx >= 0) attached.splice(idx, 1);
      },
      windowSize: () => ({ width: 1280, height: 800 }),
    });

    const input = {
      slot: "find" as const,
      visible: true,
      bounds: { x: 860, y: 60, width: 400, height: 56 },
      focusToken: 1,
      state: { kind: "find" as const, query: "secret", matchCase: false, count: "1/1", noMatches: false, mod: "⌘" },
    };
    overlays.update(input);
    expect(attached).toEqual([]); // detached while loading
    loaders.get("find")!();
    expect(attached).toEqual([views.get("find")!]);

    // Hiding detaches immediately (doesn't wait for idleDestroyMs) and raise() never re-attaches it.
    overlays.hide("find");
    expect(attached).toEqual([]);
    overlays.raise();
    expect(attached).toEqual([]);

    // Re-showing re-attaches the warm overlay immediately without recreating it.
    overlays.update({ ...input, focusToken: 2 });
    expect(attached).toEqual([views.get("find")!]);
    overlays.dispose();
    expect(attached).toEqual([]);
  });
});
