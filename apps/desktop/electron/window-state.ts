/**
 * Window size / position / maximized / fullscreen persistence with multi-monitor adaptation.
 *
 * Everything here is pure or duck-typed (no runtime `electron` import), so every
 * display arrangement, hotplug, and corrupt-file case is unit-testable:
 * - `parseWindowState` / `loadWindowState` / `saveWindowState`: tolerant read, atomic write.
 * - `resolveInitialWindowState`: where a window opens, given the saved state and the displays connected now.
 * - `reconcileWindowOnDisplays`: what (if anything) to do with a live window after a display change.
 * - `restoreAfterReattach`: move a rescued window back when its monitor returns (unless the user moved it).
 * - `attachWindowStatePersistence`: wires the above to a `BrowserWindow` + Electron `screen`.
 *
 * All rects are in logical screen points (DIP), the same space as `BrowserWindow.getBounds()`.
 */
import * as nodeFs from "node:fs";
import { join } from "node:path";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayInfo {
  id: number;
  bounds: Rect;
  workArea: Rect;
}

export interface SavedWindowState {
  /** Last normal (non-maximized, non-fullscreen) bounds in logical screen points. */
  bounds: Rect;
  isMaximized: boolean;
  isFullScreen: boolean;
  /** Display `id` and `workArea` where the window last lived (helps adapt on monitor changes). */
  displayId?: number;
  displayWorkArea?: Rect;
}

export interface MinSize {
  minWidth: number;
  minHeight: number;
}

export interface WindowDefaults extends MinSize {
  width: number;
  height: number;
}

export interface ResolvedWindowState {
  /** Normal bounds to create the window with (always visible on `displayId`'s work area). */
  bounds: Rect;
  isMaximized: boolean;
  isFullScreen: boolean;
  displayId: number;
}

export type ReconcileReason = "offscreen" | "titlebar" | "oversize" | "maximized-offscreen";

export interface ReconcileResult {
  /** New normal bounds (for a maximized window: the bounds underneath before re-maximizing). */
  bounds: Rect;
  displayId: number;
  /** Re-maximize after moving so the window fills its new screen. */
  remaximize: boolean;
  reason: ReconcileReason;
}

export const WINDOW_STATE_FILE = "window-state.json";
export const POPOUT_WINDOW_STATES_FILE = "popout-window-states.json";
export const DEFAULT_WINDOW: WindowDefaults = { width: 1280, height: 840, minWidth: 960, minHeight: 620 };
/** Height of the draggable strip at the top of the window (titlebar / traffic lights / Helm's drag bar). */
export const TITLEBAR_HEIGHT = 48;
/**
 * Slack for platform window decorations: on Windows `getBounds()` includes ~7-8px invisible resize
 * borders, so a window snapped to a screen edge (or maximized) sits slightly outside the work area.
 */
export const EDGE_TOLERANCE = 16;
const MAX_COORD = 1_000_000;

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A usable rect: finite numbers, positive size, sane magnitude. */
export function isValidRect(value: unknown): value is Rect {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return finite(r.x) && finite(r.y) && finite(r.width) && finite(r.height)
    && r.width >= 1 && r.height >= 1
    && Math.abs(r.x) < MAX_COORD && Math.abs(r.y) < MAX_COORD && r.width < MAX_COORD && r.height < MAX_COORD;
}

export function roundRect(r: Rect): Rect {
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
}

/** Overlap extent of two rects on each axis (0 when disjoint). */
export function overlap(a: Rect, b: Rect): { width: number; height: number } {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return { width, height };
}

export function intersectionArea(a: Rect, b: Rect): number {
  const o = overlap(a, b);
  return o.width * o.height;
}

/** Minimum visible extent that still lets a user see and grab the window. */
function minVisible(bounds: Rect): { width: number; height: number } {
  return { width: Math.min(120, bounds.width * 0.25), height: Math.min(80, bounds.height * 0.25) };
}

/** Enough of `bounds` lies inside `area` to be seen and grabbed. */
export function isMeaningfullyVisible(bounds: Rect, area: Rect): boolean {
  const o = overlap(bounds, area);
  const min = minVisible(bounds);
  return o.width > 0 && o.height > 0 && o.width >= min.width && o.height >= min.height;
}

/** The top drag strip sits inside `workArea` (not under the menu bar, not below the bottom edge) with grabbable width. */
export function isTitlebarReachable(bounds: Rect, workArea: Rect, tolerance = 0): boolean {
  const horizontal = overlap({ ...bounds, height: 1 }, { ...workArea, y: bounds.y, height: 1 }).width;
  return horizontal >= minVisible(bounds).width
    && bounds.y >= workArea.y - tolerance
    && bounds.y <= workArea.y + workArea.height - TITLEBAR_HEIGHT;
}

/** Fraction (0..1) of the window's area covered by any connected work area (displays never overlap). */
export function visibleFraction(bounds: Rect, displays: readonly DisplayInfo[]): number {
  const area = bounds.width * bounds.height;
  if (area <= 0) return 0;
  const covered = displays.reduce((sum, d) => sum + intersectionArea(bounds, d.workArea), 0);
  return Math.min(1, covered / area);
}

const clamp = (value: number, lo: number, hi: number) => Math.min(Math.max(value, lo), Math.max(lo, hi));

/** Fit the size to the work area (honoring min size where the screen allows) and keep the whole window inside it. */
export function clampBoundsToWorkArea(bounds: Rect, workArea: Rect, min: MinSize): Rect {
  const width = Math.min(Math.max(bounds.width, min.minWidth), workArea.width);
  const height = Math.min(Math.max(bounds.height, min.minHeight), workArea.height);
  const x = clamp(bounds.x, workArea.x, workArea.x + workArea.width - width);
  const y = clamp(bounds.y, workArea.y, workArea.y + workArea.height - height);
  return roundRect({ x, y, width, height });
}

/** Center a (clamped) size inside the work area. */
export function centerInWorkArea(size: { width: number; height: number }, workArea: Rect, min: MinSize): Rect {
  const width = Math.min(Math.max(size.width, min.minWidth), workArea.width);
  const height = Math.min(Math.max(size.height, min.minHeight), workArea.height);
  return roundRect({
    x: workArea.x + (workArea.width - width) / 2,
    y: workArea.y + (workArea.height - height) / 2,
    width,
    height,
  });
}

function distanceToRect(px: number, py: number, r: Rect): number {
  const dx = Math.max(r.x - px, 0, px - (r.x + r.width));
  const dy = Math.max(r.y - py, 0, py - (r.y + r.height));
  return Math.hypot(dx, dy);
}

/**
 * Like `screen.getDisplayMatching`: the display with the largest overlap with `rect`; when it overlaps
 * none, the display nearest to its center; `primary` only when there are no displays at all.
 */
export function displayMatchingRect(rect: Rect, displays: readonly DisplayInfo[], primary: DisplayInfo): DisplayInfo {
  let best: DisplayInfo | undefined;
  let bestArea = 0;
  for (const d of displays) {
    const area = intersectionArea(rect, d.bounds);
    if (area > bestArea) { best = d; bestArea = area; }
  }
  if (best) return best;
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  let nearest: DisplayInfo | undefined;
  let nearestDistance = Infinity;
  for (const d of displays) {
    const distance = distanceToRect(cx, cy, d.bounds);
    if (distance < nearestDistance) { nearest = d; nearestDistance = distance; }
  }
  return nearest ?? primary;
}

/** Display whose work area shows the most of `bounds`, among those where it is meaningfully visible. */
function bestVisibleDisplay(bounds: Rect, displays: readonly DisplayInfo[], requireTitlebar: boolean): DisplayInfo | undefined {
  let best: DisplayInfo | undefined;
  let bestArea = 0;
  for (const d of displays) {
    if (!isMeaningfullyVisible(bounds, d.workArea)) continue;
    if (requireTitlebar && !isTitlebarReachable(bounds, d.workArea, EDGE_TOLERANCE)) continue;
    const area = intersectionArea(bounds, d.workArea);
    if (area > bestArea) { best = d; bestArea = area; }
  }
  return best;
}

const translate = (r: Rect, dx: number, dy: number): Rect => ({ ...r, x: r.x + dx, y: r.y + dy });

export function rectsClose(a: Rect, b: Rect, tolerance = 2): boolean {
  return Math.abs(a.x - b.x) <= tolerance && Math.abs(a.y - b.y) <= tolerance
    && Math.abs(a.width - b.width) <= tolerance && Math.abs(a.height - b.height) <= tolerance;
}

const connectedDisplays = (displays: readonly DisplayInfo[], primary: DisplayInfo) => (displays.length ? displays : [primary]);

// ---------------------------------------------------------------------------
// Startup resolution
// ---------------------------------------------------------------------------

/**
 * Where to open a window: the saved bounds on the display they belong to (clamped so the whole window
 * and its drag strip are on screen), or a centered default on the primary display.
 */
export function resolveInitialWindowState(
  saved: SavedWindowState | undefined,
  displays: readonly DisplayInfo[],
  primaryDisplay: DisplayInfo,
  defaults: WindowDefaults = DEFAULT_WINDOW,
): ResolvedWindowState {
  const all = connectedDisplays(displays, primaryDisplay);
  const centeredOnPrimary = (size: { width: number; height: number }): ResolvedWindowState => ({
    bounds: centerInWorkArea(size, primaryDisplay.workArea, defaults),
    isMaximized: saved?.isMaximized ?? false,
    isFullScreen: saved?.isFullScreen ?? false,
    displayId: primaryDisplay.id,
  });
  if (!saved || !isValidRect(saved.bounds)) return { ...centeredOnPrimary(defaults), isMaximized: false, isFullScreen: false };

  let bounds = roundRect(saved.bounds);
  const visibleOn = (d: DisplayInfo) => isMeaningfullyVisible(bounds, d.workArea) && isTitlebarReachable(bounds, d.workArea, EDGE_TOLERANCE);

  let target: DisplayInfo | undefined;
  const remembered = saved.displayId === undefined ? undefined : all.find((d) => d.id === saved.displayId);
  if (remembered && visibleOn(remembered)) {
    target = remembered;
  } else if (remembered && saved.displayWorkArea && isValidRect(saved.displayWorkArea)) {
    // Same monitor, but the arrangement moved it (e.g. now left of the laptop instead of right): follow the monitor.
    const moved = translate(bounds, remembered.workArea.x - saved.displayWorkArea.x, remembered.workArea.y - saved.displayWorkArea.y);
    if (isMeaningfullyVisible(moved, remembered.workArea)) {
      bounds = moved;
      target = remembered;
    }
  }
  // Prefer a display where the drag strip is reachable; a visible window whose titlebar is just off the work area
  // (e.g. under the menu bar) is nudged back by the clamp below rather than re-centered.
  target ??= bestVisibleDisplay(bounds, all, true) ?? bestVisibleDisplay(bounds, all, false);

  // Nothing connected shows the window (monitor unplugged, arrangement changed): center it on the primary display.
  if (!target) return centeredOnPrimary(bounds);

  return {
    bounds: clampBoundsToWorkArea(bounds, target.workArea, defaults),
    isMaximized: saved.isMaximized,
    isFullScreen: saved.isFullScreen,
    displayId: target.id,
  };
}

// ---------------------------------------------------------------------------
// Live display changes
// ---------------------------------------------------------------------------

/**
 * Decide whether a live window must move after displays were added, removed, or changed resolution.
 * Returns `undefined` when the window is fine where it is — plugging in a monitor never yanks a
 * window that is comfortably visible. Callers skip minimized windows.
 *
 * @param currentBounds `getBounds()` (for a maximized window: the maximized rect).
 * @param normalBounds  `getNormalBounds()` for a maximized window (the size to restore underneath).
 */
export function reconcileWindowOnDisplays(
  currentBounds: Rect,
  isMaximized: boolean,
  isFullScreen: boolean,
  displays: readonly DisplayInfo[],
  primaryDisplay: DisplayInfo,
  minSize: MinSize,
  normalBounds?: Rect,
): ReconcileResult | undefined {
  // Fullscreen windows own their Space / monitor; the OS moves them (macOS) and they rejoin on leave.
  if (isFullScreen || !isValidRect(currentBounds)) return undefined;
  const all = connectedDisplays(displays, primaryDisplay);

  if (isMaximized) {
    const fits = all.some((d) => {
      const wa = d.workArea;
      return currentBounds.x >= wa.x - EDGE_TOLERANCE && currentBounds.y >= wa.y - EDGE_TOLERANCE
        && currentBounds.x + currentBounds.width <= wa.x + wa.width + EDGE_TOLERANCE
        && currentBounds.y + currentBounds.height <= wa.y + wa.height + EDGE_TOLERANCE;
    });
    if (fits) return undefined;
    const target = bestVisibleDisplay(currentBounds, all, false) ?? displayMatchingRect(currentBounds, all, primaryDisplay);
    const underneath = normalBounds && isValidRect(normalBounds) ? normalBounds : currentBounds;
    const bounds = isMeaningfullyVisible(underneath, target.workArea)
      ? clampBoundsToWorkArea(underneath, target.workArea, minSize)
      : centerInWorkArea(underneath, target.workArea, minSize);
    return { bounds, displayId: target.id, remaximize: true, reason: "maximized-offscreen" };
  }

  const visibleTarget = bestVisibleDisplay(currentBounds, all, false);
  const titlebarOk = all.some((d) => isTitlebarReachable(currentBounds, d.workArea, EDGE_TOLERANCE));
  if (visibleTarget && titlebarOk) {
    const wa = visibleTarget.workArea;
    const oversize = currentBounds.width > wa.width + 2 * EDGE_TOLERANCE || currentBounds.height > wa.height + 2 * EDGE_TOLERANCE;
    // A window deliberately spanning two monitors is fine; one hanging off the edge of a shrunken screen is not.
    if (!oversize || visibleFraction(currentBounds, all) >= 0.98) return undefined;
  }

  const target = visibleTarget ?? displayMatchingRect(currentBounds, all, primaryDisplay);
  const reason: ReconcileReason = !visibleTarget ? "offscreen" : !titlebarOk ? "titlebar" : "oversize";
  const bounds = visibleTarget
    ? clampBoundsToWorkArea(currentBounds, target.workArea, minSize)
    : centerInWorkArea(currentBounds, target.workArea, minSize);
  if (rectsClose(bounds, currentBounds, 0)) return undefined;
  return { bounds, displayId: target.id, remaximize: false, reason };
}

/** A window Helm moved off a disconnected monitor, remembered so it can go home when the monitor returns. */
export interface RescueRecord {
  fromDisplayId: number;
  fromWorkArea: Rect;
  /** Normal bounds before the rescue (on the old monitor). */
  previousBounds: Rect;
  /** Normal bounds Helm placed the window at; if they differ now, the user moved it and wins. */
  rescuedBounds: Rect;
}

/**
 * When the monitor a window was rescued from is connected again and the user has not moved or resized
 * the window since, return its original bounds (clamped to the returning monitor). Otherwise `undefined`.
 */
export function restoreAfterReattach(
  rescue: RescueRecord,
  currentNormalBounds: Rect,
  displays: readonly DisplayInfo[],
  minSize: MinSize,
): Rect | undefined {
  const home = displays.find((d) => d.id === rescue.fromDisplayId);
  if (!home || !rectsClose(currentNormalBounds, rescue.rescuedBounds)) return undefined;
  let bounds = rescue.previousBounds;
  if (!isMeaningfullyVisible(bounds, home.workArea)) {
    bounds = translate(bounds, home.workArea.x - rescue.fromWorkArea.x, home.workArea.y - rescue.fromWorkArea.y);
    if (!isMeaningfullyVisible(bounds, home.workArea)) return undefined;
  }
  return clampBoundsToWorkArea(bounds, home.workArea, minSize);
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/** Validate untrusted JSON into a saved state (or `undefined` when unusable). */
export function parseWindowState(raw: unknown): SavedWindowState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!isValidRect(r.bounds)) return undefined;
  const state: SavedWindowState = {
    bounds: roundRect(r.bounds),
    isMaximized: r.isMaximized === true,
    isFullScreen: r.isFullScreen === true,
  };
  if (finite(r.displayId)) state.displayId = r.displayId;
  if (isValidRect(r.displayWorkArea)) state.displayWorkArea = roundRect(r.displayWorkArea);
  return state;
}

export interface WindowStateFs {
  readFileSync(path: string, encoding: "utf8"): string;
  writeFileSync(path: string, data: string): void;
  renameSync(from: string, to: string): void;
  mkdirSync(path: string, options: { recursive: true }): unknown;
  rmSync(path: string, options: { force: true }): void;
}

export function windowStatePath(userDataDir: string, fileName = WINDOW_STATE_FILE): string {
  return join(userDataDir, fileName);
}

/** Read `<userData>/window-state.json`; missing, unreadable, or invalid files yield `undefined`. */
export function loadWindowState(userDataDir: string, fs: WindowStateFs = nodeFs, fileName = WINDOW_STATE_FILE): SavedWindowState | undefined {
  try {
    return parseWindowState(JSON.parse(fs.readFileSync(windowStatePath(userDataDir, fileName), "utf8")));
  } catch {
    return undefined;
  }
}

/** Atomic write (temp file + rename) so a crash or forced quit never leaves a truncated file. Throws on failure. */
export function saveWindowState(userDataDir: string, state: SavedWindowState, fs: WindowStateFs = nodeFs, fileName = WINDOW_STATE_FILE): void {
  const file = windowStatePath(userDataDir, fileName);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(userDataDir, { recursive: true });
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

/** Read one pop-out window's saved state from `<userData>/popout-window-states.json`. */
export function loadPopoutWindowState(
  userDataDir: string,
  key: string,
  fs: WindowStateFs = nodeFs,
  fileName = POPOUT_WINDOW_STATES_FILE,
): SavedWindowState | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(windowStatePath(userDataDir, fileName), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    return parseWindowState((raw as Record<string, unknown>)[key]);
  } catch {
    return undefined;
  }
}

/** Atomically update one pop-out window's entry in `<userData>/popout-window-states.json`. */
export function savePopoutWindowState(
  userDataDir: string,
  key: string,
  state: SavedWindowState,
  fs: WindowStateFs = nodeFs,
  fileName = POPOUT_WINDOW_STATES_FILE,
): void {
  const file = windowStatePath(userDataDir, fileName);
  let all: Record<string, SavedWindowState> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        const parsed = parseWindowState(v);
        if (parsed) all[k] = parsed;
      }
    }
  } catch { /* fresh or corrupt file: start clean */ }
  all[key] = state;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(userDataDir, { recursive: true });
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Electron wiring (duck-typed so tests can drive it with fakes)
// ---------------------------------------------------------------------------

type Listener = (...args: any[]) => void;

/** The subset of `BrowserWindow` this module uses. */
export interface WindowLike {
  isDestroyed(): boolean;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  isMinimized(): boolean;
  getBounds(): Rect;
  getNormalBounds(): Rect;
  setBounds(bounds: Partial<Rect>): void;
  getMinimumSize(): number[];
  maximize(): void;
  unmaximize(): void;
  on(event: any, listener: Listener): unknown;
  removeListener(event: any, listener: Listener): unknown;
}

/** The subset of Electron's `screen` this module uses. */
export interface ScreenLike {
  getAllDisplays(): DisplayInfo[];
  getPrimaryDisplay(): DisplayInfo;
  on(event: any, listener: Listener): unknown;
  removeListener(event: any, listener: Listener): unknown;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface WindowStatePersistenceOptions {
  /** Other user-facing windows (e.g. popped-out Web Apps) to keep visible on display changes; never persisted. */
  extraWindows?: () => WindowLike[];
  log?: (message: string, fields?: Record<string, unknown>) => void;
  saveDebounceMs?: number;
  displayDebounceMs?: number;
  timers?: Timers;
  fs?: WindowStateFs;
  fileName?: string;
  /** Custom writer (e.g. per-key pop-out state in `popout-window-states.json`); defaults to `saveWindowState`. */
  save?: (state: SavedWindowState) => void;
  /** Seed for the in-memory state (e.g. the resolved startup state) so a pre-move close still saves sane bounds. */
  initial?: SavedWindowState;
}

export interface WindowStatePersistence {
  /** Capture the window now and write it if it changed (synchronous). */
  flush(): void;
  /** Re-check every tracked window against the connected displays now. */
  reconcileNow(): void;
  /** Last captured state. */
  current(): SavedWindowState | undefined;
  /** Flush, then remove every window / screen listener and cancel timers. Idempotent. */
  dispose(): void;
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function minSizeOf(win: WindowLike): MinSize {
  const [w, h] = (() => { try { return win.getMinimumSize(); } catch { return []; } })();
  return { minWidth: w && w > 0 ? w : 1, minHeight: h && h > 0 ? h : 1 };
}

function normalBoundsOf(win: WindowLike): Rect {
  return win.isMaximized() || win.isFullScreen() || win.isMinimized() ? win.getNormalBounds() : win.getBounds();
}

/**
 * Persist `win`'s normal bounds + maximized/fullscreen flags to `<userDataDir>/window-state.json`
 * (debounced while dragging, synchronous on close), and keep it (and `extraWindows`) visible when
 * monitors are added, removed, or change resolution.
 */
export function attachWindowStatePersistence(
  win: WindowLike,
  userDataDir: string,
  screen: ScreenLike,
  options: WindowStatePersistenceOptions = {},
): WindowStatePersistence {
  const timers = options.timers ?? defaultTimers;
  const fs = options.fs ?? nodeFs;
  const log = options.log ?? (() => {});
  const saveDelay = options.saveDebounceMs ?? 250;
  const displayDelay = options.displayDebounceMs ?? 100;

  let state: SavedWindowState | undefined = options.initial;
  let written = state ? JSON.stringify(state) : undefined;
  let saveTimer: unknown;
  let displayTimer: unknown;
  let disposed = false;
  const rescues = new Map<WindowLike, RescueRecord>();
  let lastDisplays: DisplayInfo[] = safeDisplays();

  function safeDisplays(): DisplayInfo[] {
    try { return screen.getAllDisplays(); } catch { return []; }
  }

  function capture(): void {
    if (win.isDestroyed()) return;
    // Minimized: bounds and flags are unreliable (and Windows parks minimized windows at -32000).
    if (win.isMinimized()) return;
    const isMaximized = win.isMaximized();
    const isFullScreen = win.isFullScreen();
    const current = win.getBounds();
    let bounds = state?.bounds;
    if (!isMaximized && !isFullScreen) {
      bounds = current;
    } else {
      // Keep the real normal size underneath; some platforms report the maximized rect as "normal" — ignore that.
      const normal = win.getNormalBounds();
      if (isValidRect(normal) && (!rectsClose(normal, current) || !bounds)) bounds = normal;
    }
    if (!bounds || !isValidRect(bounds)) return;
    const displays = safeDisplays();
    const next: SavedWindowState = { bounds: roundRect(bounds), isMaximized, isFullScreen };
    if (displays.length) {
      const display = displayMatchingRect(current, displays, displays[0]!);
      next.displayId = display.id;
      next.displayWorkArea = roundRect(display.workArea);
    }
    state = next;
  }

  function write(): void {
    if (!state) return;
    const json = JSON.stringify(state);
    if (json === written) return;
    try {
      if (options.save) options.save(state);
      else saveWindowState(userDataDir, state, fs, options.fileName);
      written = json;
    } catch (error) {
      log("could not save window state", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  function flush(): void {
    if (saveTimer !== undefined) { timers.clearTimeout(saveTimer); saveTimer = undefined; }
    if (disposed) return;
    capture();
    write();
  }

  function scheduleSave(): void {
    if (disposed) return;
    if (saveTimer !== undefined) timers.clearTimeout(saveTimer);
    saveTimer = timers.setTimeout(() => { saveTimer = undefined; capture(); write(); }, saveDelay);
  }

  function applyBounds(target: WindowLike, bounds: Rect, remaximize: boolean): void {
    if (remaximize) {
      target.unmaximize();
      target.setBounds(bounds);
      target.maximize();
    } else {
      target.setBounds(bounds);
    }
  }

  function reconcileWindow(target: WindowLike, displays: DisplayInfo[], primary: DisplayInfo, label: string): void {
    if (target.isDestroyed() || target.isMinimized() || target.isFullScreen()) return;
    const min = minSizeOf(target);
    const isMaximized = target.isMaximized();

    const rescue = rescues.get(target);
    if (rescue) {
      const normal = normalBoundsOf(target);
      const home = restoreAfterReattach(rescue, normal, displays, min);
      if (home) {
        rescues.delete(target);
        applyBounds(target, home, isMaximized);
        log("window returned to reconnected display", { window: label, displayId: rescue.fromDisplayId, bounds: home });
        return;
      }
      // The user moved it since: forget the old monitor.
      if (!rectsClose(normal, rescue.rescuedBounds)) rescues.delete(target);
    }

    const current = target.getBounds();
    const normal = isMaximized ? target.getNormalBounds() : current;
    const result = reconcileWindowOnDisplays(current, isMaximized, false, displays, primary, min, normal);
    if (!result) return;
    const from = lastDisplays.length ? displayMatchingRect(current, lastDisplays, lastDisplays[0]!) : undefined;
    applyBounds(target, result.bounds, result.remaximize);
    if (from && !displays.some((d) => d.id === from.id)) {
      rescues.set(target, { fromDisplayId: from.id, fromWorkArea: from.workArea, previousBounds: normal, rescuedBounds: result.bounds });
    }
    log("window moved after display change", {
      window: label, reason: result.reason, displayId: result.displayId, from: current, to: result.bounds, remaximized: result.remaximize,
    });
  }

  function reconcileNow(): void {
    if (disposed) return;
    const displays = safeDisplays();
    let primary: DisplayInfo | undefined;
    try { primary = screen.getPrimaryDisplay(); } catch { primary = displays[0]; }
    if (!primary) return;
    const windows: Array<[WindowLike, string]> = [[win, "main"]];
    try {
      for (const extra of options.extraWindows?.() ?? []) if (extra !== win) windows.push([extra, "pop-out"]);
    } catch { /* ignore */ }
    for (const [target, label] of windows) {
      try { reconcileWindow(target, displays, primary, label); } catch (error) {
        log("window reconcile failed", { window: label, error: error instanceof Error ? error.message : String(error) });
      }
    }
    lastDisplays = displays;
    for (const target of [...rescues.keys()]) if (target.isDestroyed()) rescues.delete(target);
    scheduleSave();
  }

  // macOS fires bursts of metrics events during hotplug / sleep-wake: settle first.
  function onDisplayChange(): void {
    if (disposed) return;
    if (displayTimer !== undefined) timers.clearTimeout(displayTimer);
    displayTimer = timers.setTimeout(() => { displayTimer = undefined; reconcileNow(); }, displayDelay);
  }

  // A window restored from the Dock / taskbar may have been minimized across a monitor change.
  function onRestore(): void {
    onDisplayChange();
    scheduleSave();
  }

  const windowEvents = ["resize", "move", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen"] as const;
  const screenEvents = ["display-added", "display-removed", "display-metrics-changed"] as const;
  const onClose = () => flush();
  const onClosed = () => dispose();
  for (const event of windowEvents) win.on(event, scheduleSave);
  win.on("restore", onRestore);
  win.on("close", onClose);
  win.on("closed", onClosed);
  for (const event of screenEvents) screen.on(event, onDisplayChange);

  function dispose(): void {
    if (disposed) return;
    flush();
    disposed = true;
    if (displayTimer !== undefined) { timers.clearTimeout(displayTimer); displayTimer = undefined; }
    for (const event of screenEvents) screen.removeListener(event, onDisplayChange);
    if (!win.isDestroyed()) {
      for (const event of windowEvents) win.removeListener(event, scheduleSave);
      win.removeListener("restore", onRestore);
      win.removeListener("close", onClose);
      win.removeListener("closed", onClosed);
    }
    rescues.clear();
  }

  return { flush, reconcileNow, current: () => state, dispose };
}
