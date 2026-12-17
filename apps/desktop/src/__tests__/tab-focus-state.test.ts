import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  TabFocusTracker, computeTabFocused, installTabFocusBridge, tabFocusBridgeScript, tabFocusEventNames, type TabFocusInputs,
} from "../../electron/tab-focus-state";
import { installMockElectron } from "./mock-electron";

const read = (file: string) => readFileSync(join(import.meta.dir, "..", "..", "electron", file), "utf8");

/* ------------------------------------------------------------------------- */
/* Main process: the authoritative state                                      */
/* ------------------------------------------------------------------------- */

describe("computeTabFocused", () => {
  const all: TabFocusInputs = { hostFocused: true, hostShown: true, tabShown: true, tabHasFocus: true };

  test("focused only when the host window is key and shown and the tab is on screen and holds focus", () => {
    expect(computeTabFocused(all)).toBe(true);
    for (const key of Object.keys(all) as (keyof TabFocusInputs)[]) {
      expect(computeTabFocused({ ...all, [key]: false })).toBe(false);
    }
  });
});

describe("TabFocusTracker", () => {
  test("pushes only real changes; `initial` records the starting state without pushing it", () => {
    const sent: [number, boolean][] = [];
    const tracker = new TabFocusTracker((tabId, focused) => sent.push([tabId, focused]));
    const on: TabFocusInputs = { hostFocused: true, hostShown: true, tabShown: true, tabHasFocus: true };
    const off = { ...on, hostFocused: false };

    expect(tracker.initial(1, off)).toBe(false);
    expect(sent).toEqual([]);
    tracker.sync(1, off);
    expect(sent).toEqual([]);
    tracker.sync(1, on);
    tracker.sync(1, on);
    tracker.sync(1, off);
    expect(sent).toEqual([[1, true], [1, false]]);
    tracker.sync(1, off, true);
    expect(sent.at(-1)).toEqual([1, false]);
    expect(sent).toHaveLength(3);
    tracker.forget(1);
    expect(tracker.get(1)).toBeUndefined();
  });

  test("a brief blur-then-focus (Chromium reloading a focused tab) never reaches the page; a real blur does", () => {
    const sent: [number, boolean][] = [];
    const timers = new Map<number, () => void>();
    let seq = 0;
    const tracker = new TabFocusTracker((tabId, focused) => sent.push([tabId, focused]), {
      unfocusDelayMs: 50,
      setTimer: (fn) => { const id = ++seq; timers.set(id, fn); return id; },
      clearTimer: (id) => { timers.delete(id as number); },
    });
    const on: TabFocusInputs = { hostFocused: true, hostShown: true, tabShown: true, tabHasFocus: true };
    const blurred = { ...on, tabHasFocus: false };
    tracker.initial(1, on);

    tracker.sync(1, blurred); // reload: webContents blur...
    tracker.sync(1, blurred); // (repeated signals don't stack timers)
    expect(timers.size).toBe(1);
    tracker.sync(1, on); // ...and focus again right after
    expect(timers.size).toBe(0);
    expect(sent).toEqual([]);

    tracker.sync(1, { ...on, hostFocused: false }); // ⌘Tab away
    expect(sent).toEqual([]);
    for (const [id, fn] of [...timers]) { timers.delete(id); fn(); }
    expect(sent).toEqual([[1, false]]);
    tracker.sync(1, on); // focus is pushed at once
    expect(sent).toEqual([[1, false], [1, true]]);

    tracker.sync(1, blurred);
    tracker.forget(1);
    expect(timers.size).toBe(0);
    tracker.sync(2, blurred);
    tracker.dispose();
    expect(timers.size).toBe(0);
  });
});

/** A fake OS window (main window or pop-out). */
function fakeWindow(name: string) {
  const w = { name, focused: true, visible: true, minimized: false, destroyed: false };
  return {
    w,
    isFocused: () => w.focused && w.visible && !w.minimized,
    isVisible: () => w.visible,
    isMinimized: () => w.minimized,
    isDestroyed: () => w.destroyed,
    webContents: { send: () => {}, isDestroyed: () => false, isFocused: () => false },
  };
}

type FakeWin = ReturnType<typeof fakeWindow>;

/**
 * BrowserManager's real focus-state methods (`tabFocusInputs`, `syncTabFocus`, `setBounds`,
 * `tabFocusForPage`…) running on a fake window + tab set. Only keyboard-focus side effects
 * (FocusController, activation) are stubbed.
 */
function managerHarness(proto: object, tabIds: number[]) {
  const win = fakeWindow("main");
  /** Which webContents holds keyboard focus inside each host window. */
  const focusedIn = new Map<FakeWin, number | "shell">([[win, "shell"]]);
  /** Pop-out hosts by key (`app:app_<tabId>` owns tab `<tabId>`): their window and the tab their shell shows. */
  const popouts = new Map<string, { key: string; window: FakeWin; visibleId?: number }>();
  const hostOf = (tabId: number) => popouts.get(`app:app_${tabId}`)?.window ?? win;
  const tabs = new Map(tabIds.map((tabId) => {
    let visible = false;
    return [tabId, {
      info: { tabId, url: "https://app.slack.com/client/T1/C1", appId: `app_${tabId}`, active: false },
      view: {
        setBounds: () => {},
        getVisible: () => visible,
        setVisible: (next: boolean) => { visible = next; },
        webContents: {
          isDestroyed: () => false,
          // Electron: a webContents in a hidden / unfocused window reports its own first-responder state.
          isFocused: () => focusedIn.get(hostOf(tabId)) === tabId,
          send: () => {},
        },
      },
    }] as const;
  }));
  const sent: [number, boolean][] = [];
  const self = Object.create(proto) as Record<string, unknown> & {
    visibleId?: number;
    syncTabFocus(tab?: unknown, force?: boolean): void;
    syncTabFocusAfterActivation(tab?: unknown): void;
    setBounds(bounds: unknown): void;
    tabFocusForPage(sender: unknown): boolean;
    tabFocus: TabFocusTracker;
    tabFocusTimers: Set<ReturnType<typeof setTimeout>>;
  };
  Object.assign(self, {
    disposed: false,
    win,
    tabs,
    popouts,
    visibleId: undefined,
    tabFocus: new TabFocusTracker((tabId, focused) => sent.push([tabId, focused])),
    tabFocusTimers: new Set(),
    linkTabFocus: undefined,
    // Keyboard focus moves are FocusController's (covered by focus-controller.test.ts).
    focus: { focusTab: () => {}, releaseToShell: () => {}, focusShell: () => {} },
    focusShell: () => {},
    activate: () => {},
    sendTabOverlay: () => {},
  });
  const tab = (tabId: number) => tabs.get(tabId)!;
  // Each page asked for its starting state as it loaded (all start hidden, like preloaded Web Apps).
  for (const id of tabIds) self.tabFocusForPage(tab(id).view.webContents);
  const show = (tabId: number | undefined) => self.setBounds(tabId === undefined
    ? { visible: false, x: 0, y: 0, width: 0, height: 0 }
    : { tabId, visible: true, x: 228, y: 0, width: 900, height: 700 });
  const lastFor = (tabId: number) => [...sent].reverse().find(([id]) => id === tabId)?.[1];
  return { self, win, tabs, tab, popouts, focusedIn, sent, show, lastFor };
}

describe("BrowserManager tab page focus state", () => {
  installMockElectron();
  let proto: object;
  beforeAll(async () => {
    proto = (await import("../../electron/browser-manager")).BrowserManager.prototype;
  });

  test("a background-preloaded Web App starts unfocused; the on-screen focused tab starts focused", () => {
    const h = managerHarness(proto, [1, 2]);
    // Slack preloads hidden: its preload asks before any page script runs.
    expect(h.self.tabFocusForPage(h.tab(1).view.webContents)).toBe(false);
    h.show(2);
    h.focusedIn.set(h.win, 2);
    expect(h.self.tabFocusForPage(h.tab(2).view.webContents)).toBe(true);
    // A webContents that is not a Helm tab keeps Chromium's native state.
    expect(h.self.tabFocusForPage({})).toBe(true);
  });

  test("main window blur / focus / minimize / hide / show", () => {
    const h = managerHarness(proto, [1]);
    h.show(1);
    h.focusedIn.set(h.win, 1);
    h.self.syncTabFocus();
    expect(h.sent).toEqual([[1, true]]);

    // ⌘Tab to Chrome: the tab keeps first responder inside Helm's window, but the window is not key.
    h.win.w.focused = false;
    h.self.syncTabFocus();
    expect(h.lastFor(1)).toBe(false);
    h.win.w.focused = true;
    h.self.syncTabFocus();
    expect(h.lastFor(1)).toBe(true);

    h.win.w.minimized = true;
    h.self.syncTabFocus();
    expect(h.lastFor(1)).toBe(false);
    h.win.w.minimized = false;
    h.self.syncTabFocus();
    expect(h.lastFor(1)).toBe(true);

    h.win.w.visible = false;
    h.self.syncTabFocus();
    expect(h.lastFor(1)).toBe(false);
    h.win.w.visible = true;
    h.self.syncTabFocus();
    expect(h.lastFor(1)).toBe(true);
    expect(h.sent).toEqual([[1, true], [1, false], [1, true], [1, false], [1, true], [1, false], [1, true]]);
  });

  test("switching tabs or to a shell view hides the tab, and that alone makes it unfocused", () => {
    const h = managerHarness(proto, [1, 2]);
    h.show(1);
    h.focusedIn.set(h.win, 1); // the view keeps first responder even after it is hidden
    h.self.syncTabFocus();
    expect(h.lastFor(1)).toBe(true);

    h.show(2); // Slack → another Web App
    expect(h.lastFor(1)).toBe(false);
    expect(h.lastFor(2)).toBeUndefined(); // never focused yet: nothing to change

    h.focusedIn.set(h.win, 2);
    h.self.syncTabFocus(h.tab(2));
    expect(h.lastFor(2)).toBe(true);

    h.show(undefined); // → Board / Settings (a shell view)
    expect(h.lastFor(2)).toBe(false);
  });

  test("the shell or an overlay taking focus while the tab stays visible makes it unfocused", () => {
    const h = managerHarness(proto, [1]);
    h.show(1);
    h.focusedIn.set(h.win, 1);
    h.self.syncTabFocus();
    h.focusedIn.set(h.win, "shell"); // sidebar click / ⌘P palette (tab `blur` + shell `focus` both sync)
    h.self.syncTabFocus();
    expect(h.lastFor(1)).toBe(false);
    h.focusedIn.set(h.win, 1);
    h.self.syncTabFocus(h.tab(1));
    expect(h.lastFor(1)).toBe(true);
  });

  test("a popped-out Web App follows its own window, independently of the main window", () => {
    const h = managerHarness(proto, [1, 2]);
    const pop = fakeWindow("pop");
    // Slack popped out: its pop-out shell shows tab 1 (via that window's own `setBounds`).
    h.popouts.set("app:app_1", { key: "app:app_1", window: pop, visibleId: 1 });
    h.tab(1).view.setVisible(true);
    h.focusedIn.set(pop, 1);
    h.show(2);
    h.focusedIn.set(h.win, 2);
    pop.w.focused = true;
    h.win.w.focused = false;
    h.self.syncTabFocus();
    expect(h.lastFor(1)).toBe(true);
    expect(h.lastFor(2)).toBeUndefined();

    // Main window takes focus: only the pop-out's page blurs.
    pop.w.focused = false;
    h.win.w.focused = true;
    h.self.syncTabFocus();
    expect(h.lastFor(1)).toBe(false);
    expect(h.lastFor(2)).toBe(true);

    // Main window hides the docked tab; the pop-out is unaffected by main-window `setBounds`.
    pop.w.focused = true;
    h.win.w.focused = false;
    h.show(undefined);
    expect(h.lastFor(1)).toBe(true);
    expect(h.lastFor(2)).toBe(false);

    pop.w.minimized = true;
    h.self.syncTabFocus(h.tab(1));
    expect(h.lastFor(1)).toBe(false);
  });

  test("window activation re-checks after FocusController restores the tab (no tab `focus` event needed)", async () => {
    const h = managerHarness(proto, [1]);
    h.show(1);
    h.win.w.focused = true;
    h.focusedIn.set(h.win, "shell"); // Electron's RestoreFocus put the shell first
    h.self.syncTabFocusAfterActivation();
    expect(h.lastFor(1)).toBeUndefined();
    h.focusedIn.set(h.win, 1); // FocusController's restore lands a moment later
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(h.lastFor(1)).toBe(true);
    for (const timer of h.self.tabFocusTimers) clearTimeout(timer);
  });

  test("wiring: every host / tab focus signal syncs, and FocusController's ownership is untouched on blur", () => {
    const manager = read("browser-manager.ts");
    const onBlur = manager.slice(manager.indexOf("  private readonly onWinBlur"), manager.indexOf("  private readonly onWinFocus"));
    expect(onBlur).toContain("this.focus.windowBlurred();");
    expect(onBlur).toContain("this.syncTabFocus();");
    expect(onBlur).not.toMatch(/releaseToShell|focusShell|\.focus\(\)/);
    expect(manager).toContain('for (const name of WINDOW_SHOWN_EVENTS) this.win.on(name as "show", this.onWinShownChanged);');
    expect(manager).toContain('for (const name of WINDOW_SHOWN_EVENTS) popWin.on(name as "show", syncPopTabFocus);');
    expect(manager).toContain('contents.on("blur", () => this.syncTabFocus(tab));');
    expect(manager).toContain("this.syncTabFocus(tab, true);"); // dom-ready re-push after (re)loads
    expect(manager).toContain("this.tabFocus.forget(tabId);");
    // The focus-state code only reads window / view state.
    const section = manager.slice(manager.indexOf("  /* --------------------------- tab page focus state"), manager.indexOf("  private onTabFocus("));
    expect(section).not.toMatch(/\.focus\(\)|focusShell|claimForTab|releaseToShell|debugger/);
    expect(read("focus-controller.ts")).not.toContain("tab-focus-state");
    expect(read("main.ts")).toContain("event.returnValue = browserManager ? browserManager.tabFocusForPage(event.sender) : true;");
    const preload = read("tab-preload.ts");
    expect(preload).toContain("ipcRenderer.sendSync(IPC.tabFocusQuery)");
    expect(preload).toContain("tabFocusBridgeScript(initialTabFocus(), FOCUS_EVENT_BASE)");
  });
});

/* ------------------------------------------------------------------------- */
/* Page side: the main-world bridge                                           */
/* ------------------------------------------------------------------------- */

/**
 * A fake page window. `native` is what Chromium's `Document.prototype.hasFocus` reports. Page
 * listeners are added after the bridge, as real page scripts are. Bun cannot fake `isTrusted`,
 * so "native" events are marked through the injected `isNative`.
 */
function fakePage(opts: { native: boolean; helm: boolean; viaScript?: boolean }) {
  const state = { native: opts.native };
  class FakeDocument {
    hasFocus(): boolean { return state.native; }
  }
  const win = new EventTarget() as EventTarget & Record<string, unknown>;
  Object.assign(win, { Document: FakeDocument, Event, document: new FakeDocument() });
  const nativeEvents = new WeakSet<Event>();
  const base = "helm-focus-test";
  if (opts.viaScript) {
    // Exactly what the preload injects: proves the serialized function is self-contained.
    new Function("window", tabFocusBridgeScript(opts.helm, base))(win);
  } else {
    installTabFocusBridge(win as never, opts.helm, base, (event) => nativeEvents.has(event));
  }
  const events: string[] = [];
  win.addEventListener("focus", (event) => { if (event.target === win) events.push(`focus${(event as Event).bubbles ? "(bubbles)" : ""}`); }, true);
  win.addEventListener("blur", (event) => { if (event.target === win) events.push("blur"); });
  win.addEventListener("focus", (event) => { if (event.target === win) events.push("focus:bubble-listener"); });
  const names = tabFocusEventNames(base);
  return {
    events,
    state,
    hasFocus: () => (win.document as FakeDocument).hasFocus(),
    /** Chromium changes the page's focus and fires its own window event. */
    native(type: "focus" | "blur") {
      state.native = type === "focus";
      const event = new Event(type);
      nativeEvents.add(event);
      win.dispatchEvent(event);
    },
    /** Helm's main process pushes its authoritative state (dispatched by the isolated preload). */
    helm(focused: boolean) {
      win.dispatchEvent(new Event(focused ? names.focused : names.unfocused));
    },
  };
}

describe("page focus bridge (tab preload main world)", () => {
  test("while Helm says focused, document.hasFocus() is the real one and nothing is dispatched", () => {
    const page = fakePage({ native: true, helm: true });
    expect(page.hasFocus()).toBe(true);
    page.helm(true);
    expect(page.events).toEqual([]);
    page.state.native = false;
    expect(page.hasFocus()).toBe(false);
  });

  test("Helm blur while Chromium still says focused (macOS behind Chrome): hasFocus() false + exactly one blur", () => {
    const page = fakePage({ native: true, helm: true });
    page.helm(false);
    expect(page.hasFocus()).toBe(false);
    expect(page.events).toEqual(["blur"]);
    page.helm(false); // repeated push
    expect(page.events).toEqual(["blur"]);
    // Chromium's own blur arriving afterwards is a duplicate: no page listener sees it.
    page.native("blur");
    expect(page.events).toEqual(["blur"]);

    // Back to Helm: a single focus, and hasFocus() is real again.
    page.native("focus"); // arrives before Helm's push: held back (Helm still says unfocused)
    expect(page.events).toEqual(["blur"]);
    expect(page.hasFocus()).toBe(false);
    page.helm(true);
    expect(page.hasFocus()).toBe(true);
    expect(page.events).toEqual(["blur", "focus", "focus:bubble-listener"]);
  });

  test("Chromium blurs first (Linux / X11): its blur passes through, Helm's push adds no second blur", () => {
    const page = fakePage({ native: true, helm: true });
    page.native("blur");
    expect(page.events).toEqual(["blur"]);
    page.helm(false);
    expect(page.events).toEqual(["blur"]);
    // Return: Helm's push lands before Chromium focused the page: no synthetic focus yet...
    page.helm(true);
    expect(page.events).toEqual(["blur"]);
    // ...Chromium's own focus is the one the page receives.
    page.native("focus");
    expect(page.events).toEqual(["blur", "focus", "focus:bubble-listener"]);
    page.native("focus"); // a repeated native focus is dropped
    expect(page.events).toEqual(["blur", "focus", "focus:bubble-listener"]);
    expect(page.hasFocus()).toBe(true);
  });

  test("a background-preloaded page starts unfocused and ignores a stolen native focus", () => {
    const page = fakePage({ native: true, helm: false });
    expect(page.hasFocus()).toBe(false);
    // Electron focuses a hidden attached view when it loads; FocusController hands focus back a turn later.
    page.native("focus");
    page.native("blur");
    expect(page.events).toEqual([]);
    expect(page.hasFocus()).toBe(false);
    // The user opens Slack: one focus.
    page.native("focus");
    page.helm(true);
    expect(page.events).toEqual(["focus", "focus:bubble-listener"]);
    expect(page.hasFocus()).toBe(true);
  });

  test("synthetic events are non-bubbling window events", () => {
    const page = fakePage({ native: false, helm: false });
    page.state.native = true;
    page.helm(true);
    expect(page.events).toEqual(["focus", "focus:bubble-listener"]); // no "(bubbles)"
  });

  test("the injected script (serialized bridge) installs, overrides hasFocus and dispatches", () => {
    const page = fakePage({ native: true, helm: false, viaScript: true });
    expect(page.hasFocus()).toBe(false);
    page.helm(true);
    expect(page.hasFocus()).toBe(true);
    expect(page.events).toEqual(["focus", "focus:bubble-listener"]);
    page.helm(false);
    expect(page.events.at(-1)).toBe("blur");
    expect(tabFocusBridgeScript(true, "x")).toMatch(/^[\x00-\x7f]*$/); // inline page scripts stay ASCII
  });
});
