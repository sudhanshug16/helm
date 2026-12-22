import { beforeAll, describe, expect, test } from "bun:test";
import { installMockElectron } from "./mock-electron";

/** Who holds the keyboard in a window: a tab, the window's own shell, or nobody (macOS after a focused view is removed). */
type Focus = number | "shell" | "nobody";

function fakeWindow(focus: Focus) {
  const w = {
    focus: focus as Focus, key: true, closed: false, shellFocusCalls: 0,
    isDestroyed: () => w.closed,
    isFocused: () => w.key && !w.closed,
    isVisible: () => true,
    isMinimized: () => false,
    close: () => { w.closed = true; },
    getContentBounds: () => ({ width: 1200, height: 800 }),
    contentView: {
      addChildView: () => {},
      removeChildView: (view: { tabId: number }) => { if (w.focus === view.tabId) w.focus = "nobody"; },
    },
    webContents: {
      send: () => {}, isDestroyed: () => false, isFocused: () => w.focus === "shell",
      focus: () => { w.shellFocusCalls++; w.focus = "shell"; },
    },
  };
  return w;
}
type FakeWindow = ReturnType<typeof fakeWindow>;

describe("BrowserManager: closing a tab keeps the keyboard in Helm", () => {
  installMockElectron();
  let proto: object;
  beforeAll(async () => { proto = (await import("../../electron/browser-manager")).BrowserManager.prototype; });

  /** The real `closeTab` / `setBounds` / `focusShell` / `layoutBarePopout` over fake windows and views. */
  function harness(ids: number[], opts: { focus?: Focus; appId?: string } = {}) {
    const win = fakeWindow(opts.focus ?? "shell");
    const popouts = new Map<string, Record<string, unknown>>();
    const hostWindow = (): FakeWindow => (popouts.values().next().value?.window as FakeWindow | undefined) ?? win;
    const tabs = new Map(ids.map((tabId) => {
      let visible = false;
      let destroyed = false;
      return [tabId, {
        info: { tabId, url: `https://site${tabId}.test/`, title: `Site ${tabId}`, pinned: false, active: false, ...(opts.appId && { appId: opts.appId }) },
        generation: 0,
        view: {
          tabId, setBounds: () => {}, getVisible: () => visible, setVisible: (next: boolean) => { visible = next; },
          webContents: {
            isDestroyed: () => destroyed, close: () => { destroyed = true; }, send: () => {}, debugger: { isAttached: () => false },
            isFocused: () => hostWindow().focus === tabId, focus: () => { hostWindow().focus = tabId; },
          },
        },
      }];
    }));
    const focusOf = (window: () => FakeWindow, host: () => { visibleId?: number }) => ({
      focusShell: () => {}, releaseToShell: () => {},
      focusTab: () => { const id = host().visibleId; if (id !== undefined && window().isFocused()) window().focus = id; },
    });
    const mgr = Object.assign(Object.create(proto), {
      disposed: false, win, tabs, popouts, visibleId: undefined, webApps: [], closedTabs: [], agentOpenedTabs: new Set(), opts: {},
      tabFocus: { forget: () => {} }, extensions: { removeTab: () => {} }, driver: { removeTab: () => {} }, tray: { refreshAppMenu: () => {} },
      activate: () => {}, changed: () => {}, emitTabMeta: () => {}, sendTabOverlay: () => {}, syncTabFocus: () => {}, emitPopoutChanged: () => {},
      list: () => [...tabs.values()].map((tab) => tab.info),
    }) as { visibleId?: number; focus: unknown; closeTab(id: number): { tabs: { tabId: number }[] }; setBounds(bounds: unknown): void };
    mgr.focus = focusOf(() => win, () => mgr);
    const popOut = (key: string, target: unknown, bare: boolean, visibleId: number, focus: Focus) => {
      const window = fakeWindow(focus);
      const host = { key, target, bare, window, visibleId, focus: {}, focusShellContents: () => window.webContents.focus(), dispose: () => {} };
      host.focus = focusOf(() => window, () => host);
      popouts.set(key, host);
      return { window, host };
    };
    const show = (tabId?: number) => mgr.setBounds(tabId === undefined ? { visible: false, x: 0, y: 0, width: 0, height: 0 }
      : { tabId, visible: true, x: 228, y: 90, width: 900, height: 700 });
    return { mgr, win, tabs, show, popOut };
  }

  test("closing ten focused tabs in a row never strands the keyboard", () => {
    const ids = Array.from({ length: 10 }, (_, i) => i + 1);
    const h = harness(ids);
    h.show(1);
    h.win.focus = 1; // the user clicked into the page
    for (const id of ids) {
      h.mgr.closeTab(id);
      expect<Focus>(h.win.focus).toBe("shell"); // right away, before React shows the next tab
      if (id < 10) h.show(id + 1); else h.show(undefined);
      expect<Focus>(h.win.focus).toBe("shell");
    }
    expect(h.tabs.size).toBe(0);
  });

  test("setBounds rescues focus nobody holds, and leaves a shell that has it alone", () => {
    const h = harness([1, 2]);
    h.win.focus = "nobody";
    h.show(1);
    expect<Focus>(h.win.focus).toBe("shell");
    h.show(undefined);
    h.win.focus = "nobody";
    h.mgr.visibleId = 99; // its tab is already gone
    h.show(undefined);
    expect<Focus>(h.win.focus).toBe("shell");
    const calls = h.win.shellFocusCalls;
    h.show(2);
    expect(h.win.shellFocusCalls).toBe(calls);
  });

  test("a background tab, or a window that is not focused, moves no focus", () => {
    const h = harness([1, 2, 3]);
    h.show(1);
    h.win.focus = 1;
    h.mgr.closeTab(2);
    expect<Focus>(h.win.focus).toBe(1);
    h.win.key = false; // the user is in another app
    const calls = h.win.shellFocusCalls;
    h.mgr.closeTab(1);
    h.show(3);
    expect(h.win.shellFocusCalls).toBe(calls);
  });

  test("a Web App's next sub-tab takes focus once shown", () => {
    const h = harness([1, 2], { appId: "app_slack" });
    h.show(1);
    expect<Focus>(h.win.focus).toBe(1);
    h.mgr.closeTab(1);
    expect<Focus>(h.win.focus).toBe("shell");
    h.show(2);
    expect<Focus>(h.win.focus).toBe(2);
  });

  test("pop-outs: a bare one focuses its next page, one with a shell focuses that shell", () => {
    const browser = { kind: "section", section: "browser" };
    const bare = harness([1, 2]);
    const pop = bare.popOut("section:browser", browser, true, 1, 1);
    bare.mgr.closeTab(1);
    expect(pop.host.visibleId).toBe(2);
    expect(pop.window.focus).toBe(2);
    expect(bare.win.shellFocusCalls).toBe(0);

    const full = harness([1, 2]);
    const shell = full.popOut("section:browser", browser, false, 1, 1);
    full.mgr.closeTab(1);
    expect(shell.window.focus).toBe("shell");
    expect(full.win.shellFocusCalls).toBe(0);
  });

  test("a popped-out Web App's last tab closes the window without focusing it", () => {
    const h = harness([1], { appId: "app_slack" });
    const pop = h.popOut("app:app_slack", { kind: "app", appId: "app_slack" }, false, 1, 1);
    h.mgr.closeTab(1);
    expect(pop.window.closed).toBe(true);
    expect(pop.window.shellFocusCalls).toBe(0);
  });
});
