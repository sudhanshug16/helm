import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as realFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_WINDOW,
  POPOUT_WINDOW_STATES_FILE,
  TITLEBAR_HEIGHT,
  WINDOW_STATE_FILE,
  attachWindowStatePersistence,
  clampBoundsToWorkArea,
  displayMatchingRect,
  isMeaningfullyVisible,
  loadPopoutWindowState,
  loadWindowState,
  parseWindowState,
  reconcileWindowOnDisplays,
  resolveInitialWindowState,
  restoreAfterReattach,
  savePopoutWindowState,
  saveWindowState,
  type DisplayInfo,
  type Rect,
  type SavedWindowState,
  type WindowStateFs,
} from "../../electron/window-state";

// --- Display fixtures --------------------------------------------------------------------------

/** Display with a 25pt menu bar on top (macOS-like) unless `menuBar` is 0. */
function display(id: number, x: number, y: number, width: number, height: number, menuBar = 25): DisplayInfo {
  return { id, bounds: { x, y, width, height }, workArea: { x, y: y + menuBar, width, height: height - menuBar } };
}

const laptop = display(1, 0, 0, 1440, 900); // workArea 0,25 1440x875
const externalRight = display(2, 1440, 0, 2560, 1440); // workArea 1440,25 2560x1415
const externalLeft = display(3, -1920, 0, 1920, 1080);
const externalAbove = display(4, 0, -1200, 1920, 1200);
const MIN = { minWidth: DEFAULT_WINDOW.minWidth, minHeight: DEFAULT_WINDOW.minHeight };

function inside(rect: Rect, area: Rect): boolean {
  return rect.x >= area.x && rect.y >= area.y && rect.x + rect.width <= area.x + area.width && rect.y + rect.height <= area.y + area.height;
}

function saved(bounds: Rect, extra: Partial<SavedWindowState> = {}): SavedWindowState {
  return { bounds, isMaximized: false, isFullScreen: false, ...extra };
}

// --- 1. First launch ---------------------------------------------------------------------------

describe("first launch (no saved state)", () => {
  test("centers the 1280x840 default on a large primary display", () => {
    const r = resolveInitialWindowState(undefined, [laptop, externalRight], externalRight);
    expect(r.bounds).toEqual({ x: 1440 + (2560 - 1280) / 2, y: Math.round(25 + (1415 - 840) / 2), width: 1280, height: 840 });
    expect(r.displayId).toBe(2);
    expect(r.isMaximized).toBe(false);
    expect(r.isFullScreen).toBe(false);
  });

  test("clamps the default to a small primary work area", () => {
    const small = display(9, 0, 0, 1024, 600, 0);
    const r = resolveInitialWindowState(undefined, [small], small);
    expect(r.bounds).toEqual({ x: 0, y: 0, width: 1024, height: 600 });
  });

  test("handles an empty display list by using the primary display", () => {
    const r = resolveInitialWindowState(undefined, [], laptop);
    expect(inside(r.bounds, laptop.workArea)).toBe(true);
  });
});

// --- 2. Restoring saved bounds -----------------------------------------------------------------

describe("restoring saved size and position", () => {
  test("restores exact bounds on a single monitor", () => {
    const bounds = { x: 100, y: 60, width: 1100, height: 700 };
    const r = resolveInitialWindowState(saved(bounds, { displayId: 1 }), [laptop], laptop);
    expect(r.bounds).toEqual(bounds);
    expect(r.displayId).toBe(1);
  });

  test("restores exact bounds on a secondary monitor to the right", () => {
    const bounds = { x: 2000, y: 200, width: 1600, height: 1000 };
    const r = resolveInitialWindowState(saved(bounds, { displayId: 2 }), [laptop, externalRight], laptop);
    expect(r.bounds).toEqual(bounds);
    expect(r.displayId).toBe(2);
  });

  test("restores negative coordinates on a monitor left of the primary", () => {
    const bounds = { x: -1700, y: 100, width: 1200, height: 800 };
    const r = resolveInitialWindowState(saved(bounds, { displayId: 3 }), [laptop, externalLeft], laptop);
    expect(r.bounds).toEqual(bounds);
    expect(r.displayId).toBe(3);
  });

  test("restores negative coordinates on a monitor above the primary", () => {
    const bounds = { x: 300, y: -1000, width: 1200, height: 800 };
    const r = resolveInitialWindowState(saved(bounds, { displayId: 4 }), [laptop, externalAbove], laptop);
    expect(r.bounds).toEqual(bounds);
    expect(r.displayId).toBe(4);
  });

  test("without a displayId, picks the display with the largest visible overlap", () => {
    const bounds = { x: 1300, y: 100, width: 1200, height: 800 }; // mostly on the external
    const r = resolveInitialWindowState(saved(bounds), [laptop, externalRight], laptop);
    expect(r.displayId).toBe(2);
    expect(inside(r.bounds, externalRight.workArea)).toBe(true);
    expect(r.bounds.width).toBe(1200);
  });

  test("follows a remembered monitor that moved in the arrangement (right -> left)", () => {
    const movedExternal: DisplayInfo = { ...display(2, -2560, 0, 2560, 1440) };
    const r = resolveInitialWindowState(
      saved({ x: 2000, y: 200, width: 1600, height: 1000 }, { displayId: 2, displayWorkArea: externalRight.workArea }),
      [laptop, movedExternal],
      laptop,
    );
    expect(r.displayId).toBe(2);
    expect(r.bounds).toEqual({ x: 2000 - 1440 - 2560, y: 200, width: 1600, height: 1000 });
  });

  test("a window whose titlebar is under the menu bar is pushed down into the work area", () => {
    const r = resolveInitialWindowState(saved({ x: 100, y: 5, width: 1000, height: 700 }), [laptop], laptop);
    expect(r.bounds.y).toBe(25);
    expect(r.bounds.x).toBe(100);
  });
});

// --- 3. Maximized / fullscreen ----------------------------------------------------------------

describe("maximized and fullscreen persistence", () => {
  test("restores maximized with clamped normal bounds underneath", () => {
    const r = resolveInitialWindowState(saved({ x: 80, y: 60, width: 1100, height: 700 }, { isMaximized: true, displayId: 1 }), [laptop], laptop);
    expect(r.isMaximized).toBe(true);
    expect(r.bounds).toEqual({ x: 80, y: 60, width: 1100, height: 700 });
  });

  test("restores fullscreen on the resolved display", () => {
    const r = resolveInitialWindowState(saved({ x: 2000, y: 100, width: 1500, height: 900 }, { isFullScreen: true, displayId: 2 }), [laptop, externalRight], laptop);
    expect(r.isFullScreen).toBe(true);
    expect(r.displayId).toBe(2);
  });

  test("maximized on an unplugged monitor reopens maximized, centered on the primary", () => {
    const r = resolveInitialWindowState(saved({ x: 2000, y: 100, width: 1500, height: 900 }, { isMaximized: true, displayId: 2 }), [laptop], laptop);
    expect(r.isMaximized).toBe(true);
    expect(r.displayId).toBe(1);
    expect(inside(r.bounds, laptop.workArea)).toBe(true);
  });
});

// --- 4. Monitor unplugged before launch -------------------------------------------------------

describe("external monitor unplugged before launch", () => {
  test("saved on Display 2 at x=2000 with only Display 1 (0..1440) left: centered and clamped on Display 1", () => {
    const r = resolveInitialWindowState(
      saved({ x: 2000, y: 200, width: 1600, height: 1000 }, { displayId: 2, displayWorkArea: externalRight.workArea }),
      [laptop],
      laptop,
    );
    expect(r.displayId).toBe(1);
    expect(r.bounds).toEqual({ x: 0, y: 25, width: 1440, height: 875 });
    expect(inside(r.bounds, laptop.workArea)).toBe(true);
  });

  test("a smaller window from the unplugged monitor keeps its size and is centered", () => {
    const r = resolveInitialWindowState(saved({ x: 2600, y: 300, width: 1000, height: 700 }, { displayId: 2 }), [laptop], laptop);
    expect(r.bounds).toEqual({ x: 220, y: Math.round(25 + (875 - 700) / 2), width: 1000, height: 700 });
  });

  test("a window barely peeking onto the remaining display is treated as offscreen and centered", () => {
    const r = resolveInitialWindowState(saved({ x: 1400, y: 200, width: 1200, height: 800 }), [laptop], laptop);
    // only 40px overlap < min(120, 300) => not meaningfully visible
    expect(r.bounds.x).toBe(120);
    expect(inside(r.bounds, laptop.workArea)).toBe(true);
  });
});

// --- 5. Resolution / DPI shrink ---------------------------------------------------------------

describe("display resolution shrink", () => {
  test("saved 1920x1080 on what is now a 1280x800 work area clamps to fit with a reachable titlebar", () => {
    const shrunk = display(1, 0, 0, 1280, 800, 0);
    const r = resolveInitialWindowState(saved({ x: 0, y: 0, width: 1920, height: 1080 }, { displayId: 1 }), [shrunk], shrunk);
    expect(r.bounds).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
  });

  test("bottom-right window on a shrunken display is pulled fully inside", () => {
    const shrunk = display(1, 0, 0, 1280, 800);
    const r = resolveInitialWindowState(saved({ x: 1000, y: 600, width: 1000, height: 700 }, { displayId: 1 }), [shrunk], shrunk);
    expect(inside(r.bounds, shrunk.workArea)).toBe(true);
    expect(r.bounds.width).toBe(1000);
    expect(r.bounds.height).toBe(700);
  });

  test("min size is honored when the screen allows it, and yields when it does not", () => {
    expect(clampBoundsToWorkArea({ x: 0, y: 0, width: 200, height: 100 }, laptop.workArea, MIN)).toEqual({ x: 0, y: 25, width: 960, height: 620 });
    const tiny = display(1, 0, 0, 800, 500, 0);
    expect(clampBoundsToWorkArea({ x: 0, y: 0, width: 200, height: 100 }, tiny.workArea, MIN)).toEqual({ x: 0, y: 0, width: 800, height: 500 });
  });
});

// --- 6. Live reconciliation -------------------------------------------------------------------

describe("live display changes", () => {
  test("display-removed: a window left on the vanished monitor is rescued onto the primary", () => {
    const r = reconcileWindowOnDisplays({ x: 2000, y: 200, width: 1200, height: 800 }, false, false, [laptop], laptop, MIN);
    expect(r?.reason).toBe("offscreen");
    expect(r?.displayId).toBe(1);
    expect(inside(r!.bounds, laptop.workArea)).toBe(true);
    expect(r?.remaximize).toBe(false);
  });

  test("display-metrics-changed: a titlebar above the work area is pushed down", () => {
    const r = reconcileWindowOnDisplays({ x: 100, y: -30, width: 1000, height: 700 }, false, false, [laptop], laptop, MIN);
    expect(r?.reason).toBe("titlebar");
    expect(r?.bounds).toEqual({ x: 100, y: 25, width: 1000, height: 700 });
  });

  test("a titlebar near the bottom edge is pulled up", () => {
    const r = reconcileWindowOnDisplays({ x: 100, y: 900 - TITLEBAR_HEIGHT + 10, width: 1000, height: 700 }, false, false, [laptop], laptop, MIN);
    expect(r).toBeDefined();
    expect(inside(r!.bounds, laptop.workArea)).toBe(true);
  });

  test("display-metrics-changed: a window larger than its shrunken display is fitted", () => {
    const shrunk = display(1, 0, 0, 1280, 800);
    const r = reconcileWindowOnDisplays({ x: 0, y: 25, width: 1440, height: 875 }, false, false, [shrunk], shrunk, MIN);
    expect(r?.reason).toBe("oversize");
    expect(r?.bounds).toEqual({ x: 0, y: 25, width: 1280, height: 775 });
  });

  test("display-added: a comfortably visible window is never moved", () => {
    expect(reconcileWindowOnDisplays({ x: 100, y: 60, width: 1100, height: 700 }, false, false, [laptop, externalRight], laptop, MIN)).toBeUndefined();
  });

  test("a window deliberately spanning two monitors is left alone", () => {
    expect(reconcileWindowOnDisplays({ x: 1000, y: 100, width: 1600, height: 800 }, false, false, [laptop, externalRight], laptop, MIN)).toBeUndefined();
  });

  test("a window partly dragged off the side (still grabbable) is left alone", () => {
    expect(reconcileWindowOnDisplays({ x: 1000, y: 100, width: 1000, height: 600 }, false, false, [laptop], laptop, MIN)).toBeUndefined();
  });

  test("Windows-style invisible borders (-7px) do not trigger a move", () => {
    const winDisplay = display(1, 0, 0, 1920, 1080, 0);
    expect(reconcileWindowOnDisplays({ x: -7, y: 0, width: 967, height: 1047 }, false, false, [winDisplay], winDisplay, MIN)).toBeUndefined();
  });

  test("fullscreen windows are left to the OS", () => {
    expect(reconcileWindowOnDisplays({ x: 5000, y: 5000, width: 1000, height: 700 }, false, true, [laptop], laptop, MIN)).toBeUndefined();
  });

  test("a maximized window still filling its display is left alone (incl. -8px Windows overhang)", () => {
    expect(reconcileWindowOnDisplays({ x: -8, y: 17, width: 1456, height: 891 }, true, false, [laptop], laptop, MIN)).toBeUndefined();
  });

  test("a maximized window whose display was removed is moved and re-maximized on the remaining one", () => {
    const r = reconcileWindowOnDisplays(externalRight.workArea, true, false, [laptop], laptop, MIN, { x: 1700, y: 200, width: 1200, height: 800 });
    expect(r?.remaximize).toBe(true);
    expect(r?.displayId).toBe(1);
    expect(inside(r!.bounds, laptop.workArea)).toBe(true);
    expect(r!.bounds.width).toBe(1200);
  });

  test("a maximized window overflowing a shrunken display is re-maximized to fit", () => {
    const shrunk = display(1, 0, 0, 1280, 800);
    const r = reconcileWindowOnDisplays(laptop.workArea, true, false, [shrunk], shrunk, MIN, { x: 50, y: 50, width: 1100, height: 700 });
    expect(r?.remaximize).toBe(true);
    expect(inside(r!.bounds, shrunk.workArea)).toBe(true);
  });

  test("displayMatchingRect falls back to the nearest display when nothing overlaps", () => {
    expect(displayMatchingRect({ x: 5000, y: 100, width: 100, height: 100 }, [laptop, externalRight], laptop).id).toBe(2);
    expect(displayMatchingRect({ x: -5000, y: 100, width: 100, height: 100 }, [laptop, externalRight], laptop).id).toBe(1);
  });

  test("restoreAfterReattach returns home only when the user has not moved the window", () => {
    const rescue = {
      fromDisplayId: 2, fromWorkArea: externalRight.workArea,
      previousBounds: { x: 2000, y: 200, width: 1200, height: 800 },
      rescuedBounds: { x: 120, y: 62, width: 1200, height: 800 },
    };
    expect(restoreAfterReattach(rescue, rescue.rescuedBounds, [laptop, externalRight], MIN)).toEqual(rescue.previousBounds);
    expect(restoreAfterReattach(rescue, { ...rescue.rescuedBounds, x: 300 }, [laptop, externalRight], MIN)).toBeUndefined();
    expect(restoreAfterReattach(rescue, rescue.rescuedBounds, [laptop], MIN)).toBeUndefined();
  });

  test("isMeaningfullyVisible requires both horizontal and vertical extent", () => {
    expect(isMeaningfullyVisible({ x: 1340, y: 100, width: 1000, height: 600 }, laptop.workArea)).toBe(false); // 100px < 120
    expect(isMeaningfullyVisible({ x: 1300, y: 100, width: 1000, height: 600 }, laptop.workArea)).toBe(true);
  });
});

// --- 7. Corrupt files ------------------------------------------------------------------------

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "helm-window-state-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("corrupt or invalid state", () => {
  test("missing file yields undefined", () => {
    expect(loadWindowState(tempDir())).toBeUndefined();
  });

  test.each([
    ["truncated JSON", '{"bounds":{"x":1,'],
    ["not JSON", "garbage"],
    ["empty", ""],
    ["null", "null"],
    ["array", "[1,2,3]"],
    ["string", '"hi"'],
    ["no bounds", '{"isMaximized":true}'],
    ["zero size", '{"bounds":{"x":0,"y":0,"width":0,"height":600}}'],
    ["negative size", '{"bounds":{"x":0,"y":0,"width":-800,"height":600}}'],
    ["string numbers", '{"bounds":{"x":"0","y":0,"width":800,"height":600}}'],
    ["huge", '{"bounds":{"x":1e300,"y":0,"width":800,"height":600}}'],
  ])("%s is ignored", (_name, contents) => {
    const dir = tempDir();
    writeFileSync(join(dir, WINDOW_STATE_FILE), contents);
    expect(() => loadWindowState(dir)).not.toThrow();
    expect(loadWindowState(dir)).toBeUndefined();
    const r = resolveInitialWindowState(loadWindowState(dir), [laptop], laptop);
    expect(inside(r.bounds, laptop.workArea)).toBe(true);
  });

  test("NaN / Infinity values (not representable in JSON) are rejected by the parser", () => {
    expect(parseWindowState({ bounds: { x: NaN, y: 0, width: 800, height: 600 } })).toBeUndefined();
    expect(parseWindowState({ bounds: { x: 0, y: 0, width: Infinity, height: 600 } })).toBeUndefined();
  });

  test("invalid optional fields are dropped, flags coerced to booleans", () => {
    expect(parseWindowState({ bounds: { x: 1.4, y: 2.6, width: 800, height: 600 }, isMaximized: "yes", displayId: "x", displayWorkArea: { x: 0 } }))
      .toEqual({ bounds: { x: 1, y: 3, width: 800, height: 600 }, isMaximized: false, isFullScreen: false });
  });

  test("a saved state with a garbage displayId still resolves visibly", () => {
    const r = resolveInitialWindowState(saved({ x: 100, y: 100, width: 1000, height: 700 }, { displayId: 999 }), [laptop], laptop);
    expect(r.bounds).toEqual({ x: 100, y: 100, width: 1000, height: 700 });
  });
});

// --- 8. Atomic persistence, debounce, flush ---------------------------------------------------

describe("file persistence", () => {
  test("save then load round-trips and leaves no temp file", () => {
    const dir = tempDir();
    const state = saved({ x: -1700, y: 100, width: 1200, height: 800 }, { isMaximized: true, displayId: 3, displayWorkArea: externalLeft.workArea });
    saveWindowState(dir, state);
    expect(loadWindowState(dir)).toEqual(state);
    expect(readdirSync(dir)).toEqual([WINDOW_STATE_FILE]);
  });

  test("writes go to a temp file and are renamed into place", () => {
    const dir = tempDir();
    const calls: string[] = [];
    const fs: WindowStateFs = {
      readFileSync: (p, e) => realFs.readFileSync(p, e),
      writeFileSync: (p, d) => { calls.push(`write ${p.slice(dir.length + 1)}`); realFs.writeFileSync(p, d); },
      renameSync: (a, b) => { calls.push(`rename ${a.slice(dir.length + 1)} -> ${b.slice(dir.length + 1)}`); realFs.renameSync(a, b); },
      mkdirSync: (p, o) => realFs.mkdirSync(p, o),
      rmSync: (p, o) => realFs.rmSync(p, o),
    };
    saveWindowState(dir, saved({ x: 0, y: 0, width: 1000, height: 700 }), fs);
    const tmp = `${WINDOW_STATE_FILE}.${process.pid}.tmp`;
    expect(calls).toEqual([`write ${tmp}`, `rename ${tmp} -> ${WINDOW_STATE_FILE}`]);
  });

  test("a failed rename removes the temp file and keeps the previous state", () => {
    const dir = tempDir();
    saveWindowState(dir, saved({ x: 1, y: 1, width: 1000, height: 700 }));
    const fs: WindowStateFs = {
      ...realFs,
      readFileSync: (p, e) => realFs.readFileSync(p, e),
      writeFileSync: (p, d) => realFs.writeFileSync(p, d),
      renameSync: () => { throw new Error("EXDEV"); },
      mkdirSync: (p, o) => realFs.mkdirSync(p, o),
      rmSync: (p, o) => realFs.rmSync(p, o),
    };
    expect(() => saveWindowState(dir, saved({ x: 2, y: 2, width: 900, height: 600 }), fs)).toThrow("EXDEV");
    expect(readdirSync(dir)).toEqual([WINDOW_STATE_FILE]);
    expect(loadWindowState(dir)?.bounds.x).toBe(1);
  });
});

// --- Fakes for the Electron wiring -----------------------------------------------------------

class FakeEmitter {
  private listeners = new Map<string, Set<(...args: any[]) => void>>();
  on(event: string, fn: (...args: any[]) => void) { (this.listeners.get(event) ?? this.listeners.set(event, new Set()).get(event)!).add(fn); return this; }
  removeListener(event: string, fn: (...args: any[]) => void) { this.listeners.get(event)?.delete(fn); return this; }
  emit(event: string, ...args: unknown[]) { for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args); }
  count(): number { let n = 0; for (const set of this.listeners.values()) n += set.size; return n; }
}

class FakeWindow extends FakeEmitter {
  destroyed = false;
  maximized = false;
  fullScreen = false;
  minimized = false;
  normal: Rect;
  maxRect: Rect = laptop.workArea;
  setBoundsCalls: Rect[] = [];
  constructor(bounds: Rect, readonly min: [number, number] = [960, 620]) { super(); this.normal = { ...bounds }; }
  isDestroyed() { return this.destroyed; }
  isMaximized() { return this.maximized; }
  isFullScreen() { return this.fullScreen; }
  isMinimized() { return this.minimized; }
  getBounds(): Rect { return this.minimized ? { x: -32000, y: -32000, width: 160, height: 28 } : this.maximized || this.fullScreen ? { ...this.maxRect } : { ...this.normal }; }
  getNormalBounds(): Rect { return { ...this.normal }; }
  setBounds(b: Partial<Rect>) { this.normal = { ...this.normal, ...b }; this.setBoundsCalls.push({ ...this.normal }); this.emit("move"); }
  getMinimumSize() { return [...this.min]; }
  maximize() { this.maximized = true; this.emit("maximize"); }
  unmaximize() { this.maximized = false; this.emit("unmaximize"); }
  moveTo(b: Rect) { this.normal = { ...b }; this.emit("move"); this.emit("resize"); }
}

class FakeScreen extends FakeEmitter {
  constructor(public displays: DisplayInfo[], public primary: DisplayInfo) { super(); }
  getAllDisplays() { return this.displays; }
  getPrimaryDisplay() { return this.primary; }
}

class FakeTimers {
  now = 0;
  private seq = 0;
  private pending = new Map<number, { at: number; fn: () => void }>();
  setTimeout = (fn: () => void, ms: number) => { const id = ++this.seq; this.pending.set(id, { at: this.now + ms, fn }); return id; };
  clearTimeout = (id: unknown) => { this.pending.delete(id as number); };
  advance(ms: number) {
    this.now += ms;
    for (;;) {
      const due = [...this.pending.entries()].filter(([, t]) => t.at <= this.now).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.pending.delete(due[0]);
      due[1].fn();
    }
  }
  get size() { return this.pending.size; }
}

function countingFs() {
  const writes: string[] = [];
  const fs: WindowStateFs = {
    readFileSync: (p, e) => realFs.readFileSync(p, e),
    writeFileSync: (p, d) => { writes.push(d); realFs.writeFileSync(p, d); },
    renameSync: (a, b) => realFs.renameSync(a, b),
    mkdirSync: (p, o) => realFs.mkdirSync(p, o),
    rmSync: (p, o) => realFs.rmSync(p, o),
  };
  return { fs, writes };
}

function setup(opts: { displays?: DisplayInfo[]; bounds?: Rect; extra?: FakeWindow[] } = {}) {
  const dir = tempDir();
  const timers = new FakeTimers();
  const screen = new FakeScreen(opts.displays ?? [laptop, externalRight], laptop);
  const win = new FakeWindow(opts.bounds ?? { x: 100, y: 60, width: 1100, height: 700 });
  const { fs, writes } = countingFs();
  const logs: string[] = [];
  const handle = attachWindowStatePersistence(win, dir, screen, {
    timers, fs, extraWindows: () => opts.extra ?? [], log: (m) => logs.push(m),
  });
  const read = () => JSON.parse(readFileSync(join(dir, WINDOW_STATE_FILE), "utf8")) as SavedWindowState;
  return { dir, timers, screen, win, writes, logs, handle, read };
}

describe("attachWindowStatePersistence", () => {
  test("debounces saves while dragging and writes the final bounds once", () => {
    const { win, timers, writes, read } = setup();
    for (let i = 0; i < 10; i++) { win.moveTo({ x: 100 + i * 10, y: 60, width: 1100, height: 700 }); timers.advance(50); }
    expect(writes).toHaveLength(0);
    timers.advance(250);
    expect(writes).toHaveLength(1);
    expect(read().bounds).toEqual({ x: 190, y: 60, width: 1100, height: 700 });
    expect(read().displayId).toBe(1);
    expect(read().displayWorkArea).toEqual(laptop.workArea);
  });

  test("close flushes synchronously without waiting for the debounce", () => {
    const { win, timers, writes, read, dir } = setup();
    win.moveTo({ x: 300, y: 100, width: 1000, height: 650 });
    win.emit("close");
    expect(writes).toHaveLength(1);
    expect(read().bounds).toEqual({ x: 300, y: 100, width: 1000, height: 650 });
    expect(timers.size).toBe(0);
    expect(existsSync(join(dir, `${WINDOW_STATE_FILE}.${process.pid}.tmp`))).toBe(false);
  });

  test("unchanged state is not rewritten", () => {
    const { win, handle, writes } = setup();
    win.moveTo({ x: 300, y: 100, width: 1000, height: 650 });
    handle.flush();
    handle.flush();
    win.emit("close");
    expect(writes).toHaveLength(1);
  });

  test("maximizing keeps the normal bounds underneath and sets isMaximized", () => {
    const { win, handle, read } = setup();
    win.moveTo({ x: 200, y: 100, width: 1000, height: 650 });
    win.maximize();
    handle.flush();
    expect(read()).toMatchObject({ bounds: { x: 200, y: 100, width: 1000, height: 650 }, isMaximized: true, isFullScreen: false });
    win.unmaximize();
    handle.flush();
    expect(read()).toMatchObject({ bounds: { x: 200, y: 100, width: 1000, height: 650 }, isMaximized: false });
  });

  test("a platform reporting the maximized rect as normal bounds does not clobber the saved size", () => {
    const { win, handle, read } = setup();
    win.moveTo({ x: 200, y: 100, width: 1000, height: 650 });
    handle.flush();
    win.maximized = true;
    win.getNormalBounds = () => ({ ...win.maxRect });
    win.emit("maximize");
    handle.flush();
    expect(read()).toMatchObject({ bounds: { x: 200, y: 100, width: 1000, height: 650 }, isMaximized: true });
  });

  test("fullscreen is recorded without overwriting normal bounds", () => {
    const { win, handle, read } = setup();
    win.moveTo({ x: 200, y: 100, width: 1000, height: 650 });
    win.fullScreen = true;
    win.emit("enter-full-screen");
    handle.flush();
    expect(read()).toMatchObject({ bounds: { x: 200, y: 100, width: 1000, height: 650 }, isFullScreen: true });
  });

  test("minimized windows are never captured", () => {
    const { win, handle, read } = setup();
    win.moveTo({ x: 200, y: 100, width: 1000, height: 650 });
    handle.flush();
    win.minimized = true;
    win.emit("resize");
    handle.flush();
    expect(read().bounds).toEqual({ x: 200, y: 100, width: 1000, height: 650 });
  });

  test("maximized state round-trips through restart", () => {
    const { win, handle, dir, screen } = setup();
    win.moveTo({ x: 200, y: 100, width: 1000, height: 650 });
    win.maximize();
    handle.dispose();
    const r = resolveInitialWindowState(loadWindowState(dir), screen.displays, screen.primary);
    expect(r).toEqual({ bounds: { x: 200, y: 100, width: 1000, height: 650 }, isMaximized: true, isFullScreen: false, displayId: 1 });
  });

  test("display-removed rescues an offscreen window after the debounce and logs it", () => {
    const { win, screen, timers, logs, read } = setup({ bounds: { x: 2000, y: 200, width: 1200, height: 800 } });
    screen.displays = [laptop];
    screen.emit("display-removed", {}, externalRight);
    screen.emit("display-metrics-changed", {}, laptop, ["workArea"]);
    expect(win.setBoundsCalls).toHaveLength(0);
    timers.advance(100);
    expect(win.setBoundsCalls).toHaveLength(1);
    expect(inside(win.getBounds(), laptop.workArea)).toBe(true);
    expect(logs).toContain("window moved after display change");
    timers.advance(250);
    expect(read().displayId).toBe(1);
  });

  test("display-added does not move a visible window", () => {
    const { win, screen, timers } = setup({ displays: [laptop] });
    screen.displays = [laptop, externalRight];
    screen.emit("display-added", {}, externalRight);
    timers.advance(100);
    expect(win.setBoundsCalls).toHaveLength(0);
  });

  test("a rescued window returns to its monitor when re-plugged, unless the user moved it", () => {
    const original = { x: 2000, y: 200, width: 1200, height: 800 };
    const a = setup({ bounds: original });
    a.screen.displays = [laptop];
    a.screen.emit("display-removed", {}, externalRight);
    a.timers.advance(100);
    expect(inside(a.win.getBounds(), laptop.workArea)).toBe(true);
    a.screen.displays = [laptop, externalRight];
    a.screen.emit("display-added", {}, externalRight);
    a.timers.advance(100);
    expect(a.win.getBounds()).toEqual(original);

    const b = setup({ bounds: original });
    b.screen.displays = [laptop];
    b.screen.emit("display-removed", {}, externalRight);
    b.timers.advance(100);
    b.win.moveTo({ x: 50, y: 50, width: 1000, height: 700 }); // user moved it on the laptop
    b.screen.displays = [laptop, externalRight];
    b.screen.emit("display-added", {}, externalRight);
    b.timers.advance(100);
    expect(b.win.getBounds()).toEqual({ x: 50, y: 50, width: 1000, height: 700 });
  });

  test("a maximized window on a removed display is moved and re-maximized", () => {
    const { win, screen, timers } = setup({ bounds: { x: 1700, y: 200, width: 1200, height: 800 } });
    win.maxRect = externalRight.workArea;
    win.maximize();
    screen.displays = [laptop];
    win.maxRect = laptop.workArea; // what the OS will give it after re-maximizing on the laptop
    // ...but until then getBounds still reports the old monitor:
    const realGetBounds = win.getBounds.bind(win);
    let first = true;
    win.getBounds = () => (first && win.maximized ? (first = false, { ...externalRight.workArea }) : realGetBounds());
    screen.emit("display-removed", {}, externalRight);
    timers.advance(100);
    expect(win.maximized).toBe(true);
    expect(inside(win.getNormalBounds(), laptop.workArea)).toBe(true);
  });

  test("popped-out windows are kept visible too; minimized and fullscreen ones are skipped", () => {
    const pop = new FakeWindow({ x: 2500, y: 300, width: 900, height: 600 }, [520, 420]);
    const minimized = new FakeWindow({ x: 2500, y: 300, width: 900, height: 600 }, [520, 420]);
    minimized.minimized = true;
    const full = new FakeWindow({ x: 2500, y: 300, width: 900, height: 600 }, [520, 420]);
    full.fullScreen = true;
    const { screen, timers, win } = setup({ extra: [pop, minimized, full] });
    screen.displays = [laptop];
    screen.emit("display-removed", {}, externalRight);
    timers.advance(100);
    expect(inside(pop.getBounds(), laptop.workArea)).toBe(true);
    expect(pop.getBounds().width).toBe(900);
    expect(minimized.setBoundsCalls).toHaveLength(0);
    expect(full.setBoundsCalls).toHaveLength(0);
    expect(win.setBoundsCalls).toHaveLength(0);
  });

  test("restoring a window minimized across a monitor change rescues it", () => {
    const { win, screen, timers } = setup({ bounds: { x: 2000, y: 200, width: 1200, height: 800 } });
    win.minimized = true;
    screen.displays = [laptop];
    screen.emit("display-removed", {}, externalRight);
    timers.advance(100);
    expect(win.setBoundsCalls).toHaveLength(0);
    win.minimized = false;
    win.emit("restore");
    timers.advance(100);
    expect(inside(win.getBounds(), laptop.workArea)).toBe(true);
  });

  test("dispose flushes, removes every listener and cancels timers; closed disposes too", () => {
    const { win, screen, timers, handle, writes } = setup();
    expect(win.count()).toBeGreaterThan(0);
    expect(screen.count()).toBe(3);
    win.moveTo({ x: 400, y: 100, width: 1000, height: 650 });
    screen.emit("display-metrics-changed");
    handle.dispose();
    expect(writes).toHaveLength(1);
    expect(win.count()).toBe(0);
    expect(screen.count()).toBe(0);
    expect(timers.size).toBe(0);
    handle.dispose(); // idempotent

    const second = setup();
    second.win.emit("closed");
    expect(second.screen.count()).toBe(0);
  });

  test("a failing disk does not throw from event handlers", () => {
    const dir = tempDir();
    const timers = new FakeTimers();
    const win = new FakeWindow({ x: 100, y: 60, width: 1100, height: 700 });
    const logs: string[] = [];
    const brokenFs: WindowStateFs = {
      readFileSync: () => { throw new Error("EIO"); },
      writeFileSync: () => { throw new Error("ENOSPC"); },
      renameSync: () => {},
      mkdirSync: () => undefined,
      rmSync: () => {},
    };
    const handle = attachWindowStatePersistence(win, dir, new FakeScreen([laptop], laptop), { timers, fs: brokenFs, log: (m) => logs.push(m) });
    win.moveTo({ x: 200, y: 60, width: 1100, height: 700 });
    expect(() => timers.advance(250)).not.toThrow();
    expect(() => win.emit("close")).not.toThrow();
    expect(logs).toContain("could not save window state");
    handle.dispose();
  });

  test("per-pop-out window state persists size, position, monitor, and maximized state independently per key", () => {
    const dir = tempDir();
    const timers = new FakeTimers();
    const screen = new FakeScreen([laptop, externalRight], laptop);

    const slackWin = new FakeWindow({ x: 1800, y: 120, width: 1100, height: 780 }, [520, 420]);
    const browserWin = new FakeWindow({ x: 100, y: 80, width: 1280, height: 840 }, [520, 420]);
    const slackState = attachWindowStatePersistence(slackWin, dir, screen, {
      timers,
      save: (next) => savePopoutWindowState(dir, "app:app_slack", next),
    });
    const browserState = attachWindowStatePersistence(browserWin, dir, screen, {
      timers,
      save: (next) => savePopoutWindowState(dir, "section:browser", next),
    });

    slackWin.moveTo({ x: 1920, y: 160, width: 1150, height: 800 });
    browserWin.moveTo({ x: 140, y: 90, width: 1200, height: 760 });
    browserWin.maximize();
    slackState.flush();
    browserState.flush();

    expect(existsSync(join(dir, POPOUT_WINDOW_STATES_FILE))).toBe(true);
    const savedSlack = loadPopoutWindowState(dir, "app:app_slack");
    const savedBrowser = loadPopoutWindowState(dir, "section:browser");
    expect(savedSlack).toMatchObject({ bounds: { x: 1920, y: 160, width: 1150, height: 800 }, isMaximized: false, displayId: 2 });
    expect(savedBrowser).toMatchObject({ bounds: { x: 140, y: 90, width: 1200, height: 760 }, isMaximized: true, displayId: 1 });
    expect(loadPopoutWindowState(dir, "section:board")).toBeUndefined();

    // Reopening Slack when monitor 2 is still attached restores its exact bounds on monitor 2.
    const resolvedSlack = resolveInitialWindowState(savedSlack, screen.displays, screen.primary, { width: 1200, height: 820, minWidth: 520, minHeight: 420 });
    expect(resolvedSlack).toEqual({ bounds: { x: 1920, y: 160, width: 1150, height: 800 }, isMaximized: false, isFullScreen: false, displayId: 2 });

    // Reopening Slack when monitor 2 is unplugged centers its saved size on the primary display.
    const unplugged = resolveInitialWindowState(savedSlack, [laptop], laptop, { width: 1200, height: 820, minWidth: 520, minHeight: 420 });
    expect(unplugged.displayId).toBe(1);
    expect(unplugged.bounds.width).toBe(1150);
    expect(unplugged.bounds.height).toBe(800);

    slackState.dispose();
    browserState.dispose();
  });
});
