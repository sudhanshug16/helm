import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as realFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installMockElectron } from "./mock-electron";

installMockElectron();

type QuitGuardModule = typeof import("../../electron/quit-guard");
let qg: QuitGuardModule;

beforeAll(async () => {
  qg = await import("../../electron/quit-guard");
});

// --- Fakes ---------------------------------------------------------------------------------------

/** Deterministic clock + timers: `advance(ms)` fires due timers in order. */
function fakeTime() {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (handle: unknown) => { timers.delete(handle as number); },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    },
    pending: () => timers.size,
  };
}

function memoryStore(initial?: boolean) {
  let saved: boolean | undefined = initial;
  const writes: boolean[] = [];
  return {
    store: {
      load: () => ({ warnBeforeQuit: saved ?? true }),
      save: (prefs: { warnBeforeQuit: boolean }) => { saved = prefs.warnBeforeQuit; writes.push(prefs.warnBeforeQuit); },
    },
    writes,
  };
}

function harness(opts: { enabled?: boolean } = {}) {
  const time = fakeTime();
  const { store, writes } = memoryStore(opts.enabled);
  const log: string[] = [];
  const shows: { target: unknown; durationMs: number }[] = [];
  let disposed = 0;
  const controller = new qg.QuitGuardController<string>({
    store,
    now: time.now,
    setTimeout: time.setTimeout,
    clearTimeout: time.clearTimeout,
    onQuit: () => log.push("quit"),
    onShowToast: (target, durationMs) => { log.push("show"); shows.push({ target, durationMs }); },
    onHideToast: () => log.push("hide"),
    onDispose: () => { disposed++; },
  });
  const key = { triggeredByAccelerator: true };
  return { controller, time, log, shows, writes, key, disposed: () => disposed };
}

// --- Preference persistence ----------------------------------------------------------------------

describe("warnBeforeQuit preference", () => {
  const dirs: string[] = [];
  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-quit-guard-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  test("defaults to enabled when no file exists", () => {
    expect(qg.loadQuitGuardPrefs(tmp())).toEqual({ warnBeforeQuit: true });
    const h = harness();
    expect(h.controller.isEnabled()).toBe(true);
  });

  test("setEnabled(false) persists to <userData>/quit-guard.json and survives a reload", () => {
    const dir = tmp();
    const noop = () => {};
    const make = () => new qg.QuitGuardController({ store: qg.fileQuitGuardStore(dir), onQuit: noop, onShowToast: noop, onHideToast: noop });
    const first = make();
    first.setEnabled(false);
    expect(JSON.parse(readFileSync(join(dir, qg.QUIT_GUARD_FILE), "utf8"))).toEqual({ warnBeforeQuit: false });
    expect(make().isEnabled()).toBe(false);
    make().setEnabled(true);
    expect(make().isEnabled()).toBe(true);
    // Atomic write: no temp files left behind.
    expect(readdirSync(dir)).toEqual([qg.QUIT_GUARD_FILE]);
  });

  test("corrupt or invalid files fall back to enabled", () => {
    const dir = tmp();
    const file = join(dir, qg.QUIT_GUARD_FILE);
    for (const body of ["{not json", "null", "[]", '"yes"', '{"warnBeforeQuit":"false"}', "{}"]) {
      writeFileSync(file, body);
      expect(qg.loadQuitGuardPrefs(dir)).toEqual({ warnBeforeQuit: true });
    }
    writeFileSync(file, '{"warnBeforeQuit":false,"extra":1}');
    expect(qg.loadQuitGuardPrefs(dir)).toEqual({ warnBeforeQuit: false });
  });

  test("a failed write removes the temp file and rethrows; the controller keeps the new value for the session", () => {
    const dir = tmp();
    const removed: string[] = [];
    const failingFs = {
      ...realFs,
      readFileSync: realFs.readFileSync as (path: string, encoding: "utf8") => string,
      renameSync: () => { throw new Error("EXDEV"); },
      rmSync: (path: string) => { removed.push(path); realFs.rmSync(path, { force: true }); },
    };
    expect(() => qg.saveQuitGuardPrefs(dir, { warnBeforeQuit: false }, failingFs)).toThrow("EXDEV");
    expect(removed).toHaveLength(1);
    expect(existsSync(join(dir, qg.QUIT_GUARD_FILE))).toBe(false);
    expect(readdirSync(dir)).toEqual([]);

    const noop = () => {};
    const controller = new qg.QuitGuardController({ store: qg.fileQuitGuardStore(dir, failingFs), onQuit: noop, onShowToast: noop, onHideToast: noop });
    expect(() => controller.setEnabled(false)).not.toThrow();
    expect(controller.isEnabled()).toBe(false);
  });

  test("a store that throws on load falls back to enabled", () => {
    const noop = () => {};
    const controller = new qg.QuitGuardController({
      store: { load: () => { throw new Error("EACCES"); }, save: noop },
      onQuit: noop, onShowToast: noop, onHideToast: noop,
    });
    expect(controller.isEnabled()).toBe(true);
  });
});

// --- Double-tap state machine --------------------------------------------------------------------

describe("QuitGuardController double-tap", () => {
  test("uses a 1.5s confirm window and a 120ms bounce guard by default", () => {
    expect(qg.CONFIRM_WINDOW_MS).toBe(1500);
    expect(qg.MIN_SECOND_TAP_MS).toBe(120);
    const { controller } = harness();
    expect(controller.confirmWindowMs).toBe(1500);
    expect(controller.minSecondTapMs).toBe(120);
  });

  test("first ⌘Q arms and shows the HUD over the target window without quitting", () => {
    const h = harness();
    expect(h.controller.handleQuitAccelerator(h.key, "slack-window")).toBe("armed");
    expect(h.log).toEqual(["show"]);
    expect(h.shows).toEqual([{ target: "slack-window", durationMs: 1500 }]);
    expect(h.controller.isArmed()).toBe(true);
    expect(h.time.pending()).toBe(1);
  });

  test("second ⌘Q inside [120ms, 1500ms) hides the HUD and quits", () => {
    for (const gap of [120, 400, 1499]) {
      const h = harness();
      h.controller.handleQuitAccelerator(h.key, "w");
      h.time.advance(gap);
      expect(h.controller.handleQuitAccelerator(h.key, "w")).toBe("quit");
      expect(h.log).toEqual(["show", "hide", "quit"]);
      expect(h.controller.isArmed()).toBe(false);
      expect(h.time.pending()).toBe(0);
    }
  });

  test("a bounce under 120ms is ignored and stays armed; the next tap in the window quits", () => {
    const h = harness();
    h.controller.handleQuitAccelerator(h.key);
    h.time.advance(40);
    expect(h.controller.handleQuitAccelerator(h.key)).toBe("ignored");
    h.time.advance(79); // 119ms after arming
    expect(h.controller.handleQuitAccelerator(h.key)).toBe("ignored");
    expect(h.log).toEqual(["show"]);
    expect(h.controller.isArmed()).toBe(true);
    h.time.advance(300);
    expect(h.controller.handleQuitAccelerator(h.key)).toBe("quit");
    expect(h.log).toEqual(["show", "hide", "quit"]);
  });

  test("after 1500ms the HUD hides and disarms; the next ⌘Q re-arms instead of quitting", () => {
    const h = harness();
    h.controller.handleQuitAccelerator(h.key);
    h.time.advance(1500);
    expect(h.log).toEqual(["show", "hide"]);
    expect(h.controller.isArmed()).toBe(false);
    h.time.advance(10);
    expect(h.controller.handleQuitAccelerator(h.key)).toBe("armed");
    expect(h.log).toEqual(["show", "hide", "show"]);
    expect(h.log).not.toContain("quit");
  });

  test("a late expiry timer does not let a stale arm quit", () => {
    const h = harness();
    const noFire = new qg.QuitGuardController<string>({
      store: memoryStore().store,
      now: h.time.now,
      setTimeout: () => 0, // the timer never fires (blocked event loop)
      clearTimeout: () => {},
      onQuit: () => h.log.push("quit"),
      onShowToast: () => h.log.push("show"),
      onHideToast: () => h.log.push("hide"),
    });
    noFire.handleQuitAccelerator(h.key);
    h.time.advance(1501);
    expect(noFire.handleQuitAccelerator(h.key)).toBe("armed");
    expect(h.log).toEqual(["show", "show"]);
  });

  test("a mouse click on Helm → Quit Helm (or no event) quits immediately without arming", () => {
    const click = harness();
    expect(click.controller.handleQuitAccelerator({ triggeredByAccelerator: false })).toBe("quit");
    expect(click.log).toEqual(["quit"]);
    const none = harness();
    expect(none.controller.handleQuitAccelerator(undefined)).toBe("quit");
    expect(none.log).toEqual(["quit"]);
    expect(none.time.pending()).toBe(0);
  });

  test("a mouse click while armed hides the HUD and quits", () => {
    const h = harness();
    h.controller.handleQuitAccelerator(h.key);
    h.time.advance(10);
    expect(h.controller.handleQuitAccelerator({})).toBe("quit");
    expect(h.log).toEqual(["show", "hide", "quit"]);
    expect(h.time.pending()).toBe(0);
  });

  test("disabled: the first ⌘Q quits immediately", () => {
    const h = harness({ enabled: false });
    expect(h.controller.isEnabled()).toBe(false);
    expect(h.controller.handleQuitAccelerator(h.key)).toBe("quit");
    expect(h.log).toEqual(["quit"]);
  });

  test("turning the toggle off while armed disarms and persists", () => {
    const h = harness();
    h.controller.handleQuitAccelerator(h.key);
    h.controller.setEnabled(false);
    expect(h.log).toEqual(["show", "hide"]);
    expect(h.writes).toEqual([false]);
    expect(h.time.pending()).toBe(0);
    expect(h.controller.handleQuitAccelerator(h.key)).toBe("quit");
  });

  test("dispose() clears the timer, tears down the HUD once, and later quits are never blocked", () => {
    const h = harness();
    h.controller.handleQuitAccelerator(h.key);
    h.controller.dispose();
    h.controller.dispose();
    expect(h.disposed()).toBe(1);
    expect(h.time.pending()).toBe(0);
    expect(h.controller.isArmed()).toBe(false);
    h.time.advance(5000);
    expect(h.log).toEqual(["show"]);
    expect(h.controller.handleQuitAccelerator(h.key)).toBe("quit");
    expect(h.log).toEqual(["show", "quit"]);
  });
});

// --- ⌘Q inside pages -----------------------------------------------------------------------------

describe("⌘Q pressed inside a page", () => {
  const cmdQ = { type: "keyDown", key: "q", meta: true, control: false, alt: false, shift: false, isAutoRepeat: false };

  test("isQuitShortcut matches only a plain ⌘Q keyDown on macOS", () => {
    expect(qg.isQuitShortcut(cmdQ, "darwin")).toBe(true);
    expect(qg.isQuitShortcut({ ...cmdQ, key: "Q" }, "darwin")).toBe(true);
    expect(qg.isQuitShortcut(cmdQ, "linux")).toBe(false);
    expect(qg.isQuitShortcut(cmdQ, "win32")).toBe(false);
    expect(qg.isQuitShortcut({ ...cmdQ, type: "keyUp" }, "darwin")).toBe(false);
    expect(qg.isQuitShortcut({ ...cmdQ, shift: true }, "darwin")).toBe(false);
    expect(qg.isQuitShortcut({ ...cmdQ, alt: true }, "darwin")).toBe(false);
    expect(qg.isQuitShortcut({ ...cmdQ, control: true }, "darwin")).toBe(false);
    expect(qg.isQuitShortcut({ ...cmdQ, meta: false }, "darwin")).toBe(false);
    expect(qg.isQuitShortcut({ ...cmdQ, key: "w" }, "darwin")).toBe(false);
  });

  test("interceptQuitShortcut swallows ⌘Q and hands it to the guard as a keyboard press (repeats swallowed only)", () => {
    const calls: unknown[][] = [];
    let prevented = 0;
    const event = { preventDefault: () => { prevented++; } };
    const handler = (e: unknown, target: unknown) => { calls.push([e, target]); };
    expect(qg.interceptQuitShortcut(event, cmdQ, "win", handler, "darwin")).toBe(true);
    expect(calls).toEqual([[{ triggeredByAccelerator: true }, "win"]]);
    expect(qg.interceptQuitShortcut(event, { ...cmdQ, isAutoRepeat: true }, "win", handler, "darwin")).toBe(true);
    expect(calls).toHaveLength(1);
    expect(prevented).toBe(2);
    // No handler, or not ⌘Q: untouched (left to the page and the menu).
    expect(qg.interceptQuitShortcut(event, cmdQ, "win", undefined, "darwin")).toBe(false);
    expect(qg.interceptQuitShortcut(event, { ...cmdQ, key: "w" }, "win", handler, "darwin")).toBe(false);
    expect(qg.interceptQuitShortcut(event, cmdQ, "win", handler, "linux")).toBe(false);
    expect(prevented).toBe(2);
  });

  describe("BrowserManager.handleInput (Slack / Admin / Browser tabs, pop-outs)", () => {
    type Handler = (this: unknown, tab: unknown, event: { preventDefault(): void }, input: Record<string, unknown>) => void;
    let proto: { handleInput: Handler };
    const realPlatform = process.platform;
    beforeAll(async () => {
      proto = (await import("../../electron/browser-manager")).BrowserManager.prototype as unknown as typeof proto;
    });
    afterAll(() => { Object.defineProperty(process, "platform", { value: realPlatform }); });

    function tabHarness(opts: { poppedOut?: boolean; withHandler?: boolean } = {}) {
      Object.defineProperty(process, "platform", { value: "darwin" });
      const sent: unknown[] = [];
      const quits: { event: unknown; window: unknown }[] = [];
      const mainWin = { name: "main", isDestroyed: () => false, webContents: { send: (...args: unknown[]) => sent.push(args) } };
      const popWin = { name: "popout", isDestroyed: () => false, webContents: { send: (...args: unknown[]) => sent.push(args) } };
      const tab = {
        info: { tabId: 7, url: "https://app.slack.com/client/T1", appId: "app_slack" },
        view: { webContents: { isDestroyed: () => false, getURL: () => "https://app.slack.com/client/T1", isLoading: () => false, focus: () => {} } },
      };
      const self = Object.assign(Object.create(proto), {
        disposed: false,
        visibleId: opts.poppedOut ? undefined : 7,
        popouts: new Map(opts.poppedOut ? [["app:app_slack", { key: "app:app_slack", window: popWin, visibleId: 7 }]] : []),
        win: mainWin,
        opts: opts.withHandler === false ? {} : { onQuitShortcut: (event: unknown, window: unknown) => quits.push({ event, window }) },
        focusShell: () => {},
        setZoom: () => {},
      });
      const press = (input: Record<string, unknown>) => {
        let prevented = false;
        proto.handleInput.call(self, tab, { preventDefault: () => { prevented = true; } }, { ...cmdQ, ...input });
        return prevented;
      };
      return { press, quits, sent, mainWin, popWin };
    }

    test("⌘Q in a docked Web App is routed to the quit guard with the main window", () => {
      const h = tabHarness();
      expect(h.press({})).toBe(true);
      expect(h.quits).toEqual([{ event: { triggeredByAccelerator: true }, window: h.mainWin }]);
      expect(h.sent).toEqual([]);
    });

    test("⌘Q in a popped-out Web App targets the pop-out window", () => {
      const h = tabHarness({ poppedOut: true });
      expect(h.press({})).toBe(true);
      expect(h.quits).toEqual([{ event: { triggeredByAccelerator: true }, window: h.popWin }]);
    });

    test("without a quit handler, ⌘Q is not swallowed (left to the menu accelerator)", () => {
      const h = tabHarness({ withHandler: false });
      expect(h.press({})).toBe(false);
      expect(h.quits).toEqual([]);
    });
  });
});

// --- HUD placement -------------------------------------------------------------------------------

describe("HUD placement", () => {
  const win = (bounds: { x: number; y: number; width: number; height: number }, state: Partial<{ destroyed: boolean; visible: boolean; minimized: boolean }> = {}) => ({
    isDestroyed: () => state.destroyed ?? false,
    isVisible: () => state.visible ?? true,
    isMinimized: () => state.minimized ?? false,
    getBounds: () => bounds,
  });

  test("centers the pill horizontally, 68px below the window's top edge", () => {
    const anchor = { x: 100, y: 50, width: 1280, height: 840 };
    const r = qg.quitHudBounds(anchor);
    expect(r.width).toBe(qg.HUD_PILL_WIDTH + 2 * qg.HUD_PADDING);
    expect(r.height).toBe(qg.HUD_PILL_HEIGHT + 2 * qg.HUD_PADDING);
    // Pill (inside the padding) is centered and starts 68px down.
    const pillLeft = r.x + qg.HUD_PADDING;
    expect(pillLeft - anchor.x).toBe(anchor.x + anchor.width - (pillLeft + qg.HUD_PILL_WIDTH));
    expect(r.y + qg.HUD_PADDING).toBe(anchor.y + 68);
    expect(r.x + r.width).toBeLessThanOrEqual(anchor.x + anchor.width);
  });

  test("works on displays with negative coordinates and rounds to whole points", () => {
    const r = qg.quitHudBounds({ x: -1921, y: -1200, width: 1921, height: 1200 });
    expect(Number.isInteger(r.x) && Number.isInteger(r.y)).toBe(true);
    expect(r.y).toBe(-1200 + 68 - qg.HUD_PADDING);
  });

  test("anchors to the target, else the first visible fallback window, else the work area", () => {
    const target = win({ x: 10, y: 20, width: 800, height: 600 });
    const focused = win({ x: 900, y: 0, width: 1000, height: 700 });
    const main = win({ x: 0, y: 0, width: 1280, height: 840 });
    const workArea = () => ({ x: 0, y: 25, width: 1440, height: 875 });
    expect(qg.hudAnchorRect([target, focused, main], workArea)).toEqual({ x: 10, y: 20, width: 800, height: 600 });
    expect(qg.hudAnchorRect([undefined, focused, main], workArea)).toEqual({ x: 900, y: 0, width: 1000, height: 700 });
    // Hidden (macOS ⌘W), minimized or destroyed windows are skipped.
    const hidden = win({ x: 1, y: 1, width: 1, height: 1 }, { visible: false });
    const minimized = win({ x: 2, y: 2, width: 2, height: 2 }, { minimized: true });
    const destroyed = win({ x: 3, y: 3, width: 3, height: 3 }, { destroyed: true });
    expect(qg.hudAnchorRect([hidden, minimized, destroyed, null, main], workArea)).toEqual({ x: 0, y: 0, width: 1280, height: 840 });
    expect(qg.hudAnchorRect([hidden, null, undefined], workArea)).toEqual({ x: 0, y: 25, width: 1440, height: 875 });
    expect(qg.hudAnchorRect([], () => { throw new Error("no screen"); })).toBeUndefined();
  });
});

// --- HUD window ----------------------------------------------------------------------------------

describe("QuitGuardHud", () => {
  function fakeWindow() {
    const log: string[] = [];
    let destroyed = false;
    let visible = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    const win = {
      isDestroyed: () => destroyed,
      isVisible: () => visible,
      setBounds: (b: { x: number; y: number; width: number; height: number }) => log.push(`bounds ${b.x},${b.y}`),
      showInactive: () => { visible = true; log.push("showInactive"); },
      hide: () => { visible = false; log.push("hide"); },
      destroy: () => { destroyed = true; log.push("destroy"); },
      webContents: { executeJavaScript: async (code: string) => { log.push(`js ${code}`); return true; } },
    };
    return { win, ready, log, resolveReady, rejectReady };
  }
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  function hud(anchor = { x: 0, y: 0, width: 1000, height: 800 }) {
    const windows: ReturnType<typeof fakeWindow>[] = [];
    const targets: unknown[] = [];
    const h = new qg.QuitGuardHud<string>({
      anchor: (target) => { targets.push(target); return anchor; },
      createWindow: () => {
        const w = fakeWindow();
        windows.push(w);
        return { win: w.win, ready: w.ready };
      },
    });
    return { h, windows, targets };
  }

  test("creates one window lazily, positions it, replays the progress bar, then shows it without focus", async () => {
    const { h, windows, targets } = hud();
    h.show("main", 1500);
    expect(windows).toHaveLength(1);
    expect(targets).toEqual(["main"]);
    const w = windows[0]!;
    const expected = qg.quitHudBounds({ x: 0, y: 0, width: 1000, height: 800 });
    expect(w.log).toEqual([`bounds ${expected.x},${expected.y}`]);
    w.resolveReady();
    await flush();
    expect(w.log.slice(1)).toEqual(["js window.__helmQuitHud && window.__helmQuitHud.restart(1500)", "showInactive"]);

    // Reused: hide, then show again replays the animation in the same window.
    h.hide();
    h.show("popout", 1500);
    await flush();
    expect(windows).toHaveLength(1);
    expect(w.log.slice(3)).toEqual(["hide", `bounds ${expected.x},${expected.y}`, "js window.__helmQuitHud && window.__helmQuitHud.restart(1500)", "showInactive"]);
  });

  test("a hide before the page loads cancels the pending show", async () => {
    const { h, windows } = hud();
    h.show("main", 1500);
    h.hide();
    windows[0]!.resolveReady();
    await flush();
    expect(windows[0]!.log.some((line) => line === "showInactive")).toBe(false);
  });

  test("dispose() destroys the window, cancels pending shows and ignores later calls", async () => {
    const { h, windows } = hud();
    h.show("main", 1500);
    h.dispose();
    windows[0]!.resolveReady();
    await flush();
    expect(windows[0]!.log).toContain("destroy");
    expect(windows[0]!.log).not.toContain("showInactive");
    h.show("main", 1500);
    h.hide();
    h.dispose();
    expect(windows).toHaveLength(1);
  });

  test("a page that fails to load is dropped; the next show builds a fresh window", async () => {
    const { h, windows } = hud();
    h.show("main", 1500);
    windows[0]!.rejectReady(new Error("load failed"));
    await flush();
    expect(windows[0]!.log).toContain("destroy");
    expect(windows[0]!.log).not.toContain("showInactive");
    h.show("main", 1500);
    expect(windows).toHaveLength(2);
    windows[1]!.resolveReady();
    await flush();
    expect(windows[1]!.log).toContain("showInactive");
  });

  test("the HUD page is ASCII-only, shows 'Press ⌘Q again to quit' and exposes restart()", () => {
    const html = qg.buildQuitHudHtml();
    expect(/^[\x00-\x7f]*$/.test(html)).toBe(true);
    expect(html).toContain("Press</span>");
    expect(html).toContain("&#8984;Q");
    expect(html).toContain("again to quit");
    expect(html).toContain("window.__helmQuitHud");
    expect(html).toContain("prefers-color-scheme: dark");
  });
});

// --- main.ts wiring ------------------------------------------------------------------------------

describe("main.ts wiring", () => {
  const main = readFileSync(join(import.meta.dir, "../../electron/main.ts"), "utf8");

  test("macOS app menu keeps the standard items and adds the toggle + guarded Quit", () => {
    expect(main).not.toContain('role: "appMenu"');
    const menu = main.slice(main.indexOf("function macAppMenu("), main.indexOf("function buildMenu("));
    const order = ['role: "about"', 'role: "services"', 'role: "hide"', 'role: "hideOthers"', 'role: "unhide"', "Warn Before Quitting", "Quit ${app.name}"];
    const positions = order.map((needle) => menu.indexOf(needle));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(menu).toContain('type: "checkbox"');
    expect(menu).toContain('accelerator: "CommandOrControl+Q"');
  });

  test("shutdown() disposes the quit guard; shell windows and tabs route ⌘Q through it", () => {
    const shutdown = main.slice(main.indexOf("function shutdown("), main.indexOf("if (!app.requestSingleInstanceLock())"));
    expect(shutdown).toContain("quitGuard?.dispose()");
    expect(main).toContain("interceptQuitShortcut(event, input, win, handleQuitShortcut)");
    expect(main).toContain("onQuitShortcut: handleQuitShortcut");
  });
});
