/**
 * "Warn Before Quitting (⌘Q)": the first ⌘Q shows a small floating HUD ("Press ⌘Q again to quit") and only a
 * second ⌘Q within {@link CONFIRM_WINDOW_MS} quits Helm.
 *
 * Pieces, each testable on its own:
 * - Preference persistence (`<userData>/quit-guard.json`, `{ warnBeforeQuit }`, default on): tolerant read, atomic write.
 * - {@link QuitGuardController}: the pure double-tap state machine (injectable clock, timers, HUD and quit callbacks).
 * - {@link quitHudBounds} / {@link hudAnchorRect}: where the HUD sits (centered, near the top of the active Helm window).
 * - {@link QuitGuardHud}: the non-activating, click-through floating pill. It is a separate window, not a DOM toast,
 *   because Web Apps and Browser tabs are native `WebContentsView`s drawn over the shell DOM.
 * - {@link interceptQuitShortcut}: routes ⌘Q pressed inside a page (Slack, Admin, a Browser tab, a pop-out) through the
 *   same controller. Third-party pages could otherwise swallow it (keydown `preventDefault`) before the menu accelerator
 *   sees it. `preventDefault()` in `before-input-event` also suppresses the menu accelerator, so one press is counted once.
 *
 * Only ⌘Q pressed on the keyboard is guarded. Helm → Quit Helm clicked with the mouse, Dock → Quit, logout / restart,
 * the updater and every other `app.quit()` / `app.exit()` path quit straight away.
 */
import * as nodeFs from "node:fs";
import { join } from "node:path";
import { BrowserWindow, screen } from "electron";
import { diag } from "./diagnostics";
import { preventPanelActivation } from "./mac-panel";

// --- Preference persistence ----------------------------------------------------------------------

export const QUIT_GUARD_FILE = "quit-guard.json";

export interface QuitGuardPrefs {
  warnBeforeQuit: boolean;
}

export const DEFAULT_QUIT_GUARD_PREFS: Readonly<QuitGuardPrefs> = Object.freeze({ warnBeforeQuit: true });

export interface QuitGuardFs {
  readFileSync(path: string, encoding: "utf8"): string;
  writeFileSync(path: string, data: string): void;
  renameSync(from: string, to: string): void;
  mkdirSync(path: string, options: { recursive: true }): unknown;
  rmSync(path: string, options: { force: true }): void;
}

/** Anything that is not `{ warnBeforeQuit: boolean }` falls back to the default (on). */
export function parseQuitGuardPrefs(raw: unknown): QuitGuardPrefs {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>).warnBeforeQuit : undefined;
  return { warnBeforeQuit: typeof value === "boolean" ? value : DEFAULT_QUIT_GUARD_PREFS.warnBeforeQuit };
}

/** Read `<userData>/quit-guard.json`; missing, unreadable or corrupt files yield the default. */
export function loadQuitGuardPrefs(userDataDir: string, fs: QuitGuardFs = nodeFs): QuitGuardPrefs {
  try {
    return parseQuitGuardPrefs(JSON.parse(fs.readFileSync(join(userDataDir, QUIT_GUARD_FILE), "utf8")));
  } catch {
    return { ...DEFAULT_QUIT_GUARD_PREFS };
  }
}

/** Atomic write (temp file + rename, like `window-state.ts`). Throws on failure. */
export function saveQuitGuardPrefs(userDataDir: string, prefs: QuitGuardPrefs, fs: QuitGuardFs = nodeFs): void {
  const file = join(userDataDir, QUIT_GUARD_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(userDataDir, { recursive: true });
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ warnBeforeQuit: prefs.warnBeforeQuit }, null, 2)}\n`);
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

export interface QuitGuardStore {
  load(): QuitGuardPrefs;
  save(prefs: QuitGuardPrefs): void;
}

export function fileQuitGuardStore(userDataDir: string, fs: QuitGuardFs = nodeFs): QuitGuardStore {
  return {
    load: () => loadQuitGuardPrefs(userDataDir, fs),
    save: (prefs) => saveQuitGuardPrefs(userDataDir, prefs, fs),
  };
}

// --- Double-tap state machine --------------------------------------------------------------------

/** How long the HUD waits for the second ⌘Q. */
export const CONFIRM_WINDOW_MS = 1500;
/** A second ⌘Q sooner than this is key bounce / an instant repeat, not a deliberate double-tap. */
export const MIN_SECOND_TAP_MS = 120;

/** The bit of Electron's menu-click `KeyboardEvent` we read. */
export interface QuitAcceleratorEvent {
  triggeredByAccelerator?: boolean;
}

export type QuitGuardOutcome = "armed" | "ignored" | "quit";

export interface QuitGuardControllerOptions<W> {
  store: QuitGuardStore;
  onQuit(): void;
  onShowToast(target: W | undefined, durationMs: number): void;
  onHideToast(): void;
  /** Called once from {@link QuitGuardController.dispose} (tear down the HUD window). */
  onDispose?(): void;
  now?(): number;
  setTimeout?(fn: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
  confirmWindowMs?: number;
  minSecondTapMs?: number;
}

export class QuitGuardController<W = unknown> {
  readonly confirmWindowMs: number;
  readonly minSecondTapMs: number;
  private enabled: boolean;
  private armedAt: number | undefined;
  private timer: unknown;
  private disposed = false;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly cancel: (handle: unknown) => void;

  constructor(private readonly opts: QuitGuardControllerOptions<W>) {
    this.confirmWindowMs = opts.confirmWindowMs ?? CONFIRM_WINDOW_MS;
    this.minSecondTapMs = opts.minSecondTapMs ?? MIN_SECOND_TAP_MS;
    this.now = opts.now ?? Date.now;
    this.schedule = opts.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.cancel = opts.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    let enabled: boolean = DEFAULT_QUIT_GUARD_PREFS.warnBeforeQuit;
    try { enabled = opts.store.load().warnBeforeQuit; } catch { /* default */ }
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isArmed(): boolean {
    return this.armedAt !== undefined;
  }

  /** Flip the preference and persist it (a failed write keeps the new value for this session). */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.disarm();
    try {
      this.opts.store.save({ warnBeforeQuit: enabled });
    } catch (error) {
      diag.warn("app", "quit guard: could not save preference", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * The Quit menu item (or a ⌘Q pressed inside a page). Only a keyboard ⌘Q is guarded: a mouse click on the menu
   * item (`triggeredByAccelerator` false / no event) or a disabled guard quits at once.
   */
  handleQuitAccelerator(event: QuitAcceleratorEvent | undefined, target?: W): QuitGuardOutcome {
    if (this.disposed || !this.enabled || !event?.triggeredByAccelerator) return this.quit();
    const now = this.now();
    if (this.armedAt !== undefined && now - this.armedAt <= this.confirmWindowMs) {
      if (now - this.armedAt < this.minSecondTapMs) return "ignored";
      return this.quit();
    }
    // Not armed, or the previous arm outlived its window (its timer is late): arm afresh.
    this.clearTimer();
    this.armedAt = now;
    this.opts.onShowToast(target, this.confirmWindowMs);
    this.timer = this.schedule(() => {
      this.timer = undefined;
      this.armedAt = undefined;
      this.opts.onHideToast();
    }, this.confirmWindowMs);
    return "armed";
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
    this.armedAt = undefined;
    this.opts.onDispose?.();
  }

  private quit(): "quit" {
    this.disarm();
    this.opts.onQuit();
    return "quit";
  }

  private disarm(): void {
    this.clearTimer();
    if (this.armedAt === undefined) return;
    this.armedAt = undefined;
    this.opts.onHideToast();
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    this.cancel(this.timer);
    this.timer = undefined;
  }
}

// --- ⌘Q pressed inside a page --------------------------------------------------------------------

export interface QuitKeyInput {
  type: string;
  key: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
  isAutoRepeat?: boolean;
}

/** ⌘Q (macOS only: Helm has no Quit accelerator elsewhere). */
export function isQuitShortcut(input: QuitKeyInput, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" && input.type === "keyDown" && input.meta && !input.control && !input.alt && !input.shift
    && input.key.toLowerCase() === "q";
}

/**
 * `before-input-event` hook: take ⌘Q away from the page (and from the menu accelerator, so it is not counted twice)
 * and hand it to the quit guard. Held-key repeats are swallowed so holding ⌘Q never counts as a double-tap.
 * Returns whether the key was handled. Without a handler nothing is intercepted.
 */
export function interceptQuitShortcut<W>(
  event: { preventDefault(): void },
  input: QuitKeyInput,
  target: W,
  handler: ((event: QuitAcceleratorEvent, target: W) => unknown) | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!handler || !isQuitShortcut(input, platform)) return false;
  event.preventDefault();
  if (!input.isAutoRepeat) handler({ triggeredByAccelerator: true }, target);
  return true;
}

// --- HUD placement -------------------------------------------------------------------------------

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const HUD_PILL_WIDTH = 236;
export const HUD_PILL_HEIGHT = 40;
/** Transparent margin around the pill so its CSS shadow is not clipped (the window itself has no shadow). */
export const HUD_PADDING = 16;
/** Pill top edge, measured from the anchor's top edge (clears the title bar / tab strip). */
export const HUD_TOP_OFFSET = 68;

/** Window bounds that center the pill horizontally, {@link HUD_TOP_OFFSET} below the anchor's top edge. */
export function quitHudBounds(anchor: Rect): Rect {
  const width = HUD_PILL_WIDTH + HUD_PADDING * 2;
  const height = HUD_PILL_HEIGHT + HUD_PADDING * 2;
  return {
    x: Math.round(anchor.x + (anchor.width - width) / 2),
    y: Math.round(anchor.y + HUD_TOP_OFFSET - HUD_PADDING),
    width,
    height,
  };
}

export interface HudAnchorWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  getBounds(): Rect;
}

/** The first on-screen candidate window's bounds, else the fallback work area (undefined if even that fails). */
export function hudAnchorRect(
  candidates: ReadonlyArray<HudAnchorWindow | null | undefined>,
  fallbackWorkArea: () => Rect | undefined,
): Rect | undefined {
  for (const win of candidates) {
    try {
      if (win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()) return win.getBounds();
    } catch { /* destroyed mid-check */ }
  }
  try {
    return fallbackWorkArea();
  } catch {
    return undefined;
  }
}

// --- HUD window ----------------------------------------------------------------------------------

/** ASCII only (Bun's bundler escapes non-ASCII in template strings): `&#8984;` is ⌘. */
export function buildQuitHudHtml(): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<style>
  :root {
    --bg: rgba(250, 250, 250, 0.94);
    --fg: #1d1d1f;
    --muted: rgba(29, 29, 31, 0.62);
    --border: rgba(0, 0, 0, 0.10);
    --key-bg: rgba(0, 0, 0, 0.06);
    --key-border: rgba(0, 0, 0, 0.14);
    --bar: rgba(29, 29, 31, 0.38);
    --shadow: 0 6px 18px rgba(0, 0, 0, 0.16), 0 1px 3px rgba(0, 0, 0, 0.10);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: rgba(40, 40, 43, 0.94);
      --fg: #f5f5f7;
      --muted: rgba(245, 245, 247, 0.66);
      --border: rgba(255, 255, 255, 0.12);
      --key-bg: rgba(255, 255, 255, 0.10);
      --key-border: rgba(255, 255, 255, 0.18);
      --bar: rgba(245, 245, 247, 0.45);
      --shadow: 0 6px 20px rgba(0, 0, 0, 0.45), 0 1px 3px rgba(0, 0, 0, 0.35);
    }
  }
  html, body { margin: 0; height: 100%; background: transparent; overflow: hidden; user-select: none; cursor: default; }
  body { display: flex; align-items: center; justify-content: center; font: 500 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  .pill {
    position: relative; box-sizing: border-box; width: ${HUD_PILL_WIDTH}px; height: ${HUD_PILL_HEIGHT}px;
    display: flex; align-items: center; justify-content: center; gap: 6px;
    background: var(--bg); color: var(--muted); border: 0.5px solid var(--border); border-radius: 12px;
    box-shadow: var(--shadow); overflow: hidden; -webkit-backdrop-filter: blur(20px); backdrop-filter: blur(20px);
  }
  .pill.in { animation: pop 140ms ease-out; }
  .key {
    color: var(--fg); font-weight: 600; font-size: 12px; letter-spacing: 0.02em; padding: 3px 6px 4px;
    border-radius: 5px; background: var(--key-bg); border: 0.5px solid var(--key-border);
  }
  .text { color: var(--fg); }
  .bar { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: var(--bar); transform-origin: left center; }
  @keyframes pop { from { opacity: 0; transform: translateY(-4px) scale(0.98); } to { opacity: 1; transform: none; } }
  @keyframes deplete { from { transform: scaleX(1); } to { transform: scaleX(0); } }
  @media (prefers-reduced-motion: reduce) { .pill.in { animation: none; } }
</style></head>
<body>
  <div class="pill" id="pill" role="status" aria-live="polite">
    <span class="text">Press</span><span class="key">&#8984;Q</span><span class="text">again to quit</span>
    <div class="bar" id="bar"></div>
  </div>
<script>
  window.__helmQuitHud = {
    restart: function (ms) {
      var pill = document.getElementById("pill");
      var bar = document.getElementById("bar");
      pill.classList.remove("in");
      bar.style.animation = "none";
      void pill.offsetWidth;
      pill.classList.add("in");
      bar.style.animation = "deplete " + ms + "ms linear forwards";
      return true;
    }
  };
</script>
</body></html>`;
}

/** The parts of a `BrowserWindow` the HUD drives (fakes in tests). */
export interface QuitHudWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  setBounds(bounds: Rect): void;
  showInactive(): void;
  hide(): void;
  destroy(): void;
  webContents: { executeJavaScript(code: string): Promise<unknown> };
}

export interface QuitHudWindowHandle {
  win: QuitHudWindow;
  /** Resolves once the page has loaded (rejects if it cannot). */
  ready: Promise<void>;
}

export interface QuitGuardHudOptions<W> {
  /** Where to center the pill for this target (`hudAnchorRect`); undefined leaves the window where it is. */
  anchor(target: W | undefined): Rect | undefined;
  /** Window factory (tests); defaults to {@link createQuitHudWindow}. */
  createWindow?(bounds: Rect): QuitHudWindowHandle;
  /** Destroy the hidden HUD window after this many idle ms (0 disables; default 15s). */
  idleDestroyMs?: number;
}

const DEFAULT_QUIT_HUD_IDLE_DESTROY_MS = 15_000;

/**
 * The floating "Press ⌘Q again to quit" pill. One window, created on first use and reused briefly while hidden,
 * then destroyed once idle so its unthrottled renderer doesn't sit in RAM between rare ⌘Q presses.
 */
export class QuitGuardHud<W = unknown> {
  private handle: QuitHudWindowHandle | undefined;
  private idleTimer?: ReturnType<typeof setTimeout>;
  /** Bumped by every show / hide / dispose so a late page load never shows a stale request. */
  private seq = 0;
  private disposed = false;

  constructor(private readonly opts: QuitGuardHudOptions<W>) {}

  show(target: W | undefined, durationMs: number): void {
    if (this.disposed) return;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const token = ++this.seq;
    const anchor = this.opts.anchor(target);
    const bounds = anchor ? quitHudBounds(anchor) : undefined;
    const handle = this.ensureWindow(bounds);
    if (!handle) return;
    const { win, ready } = handle;
    if (bounds) {
      try { win.setBounds(bounds); } catch { /* ignore */ }
    }
    const live = () => token === this.seq && !this.disposed && this.handle === handle && !win.isDestroyed();
    void ready
      .then(() => (live() ? win.webContents.executeJavaScript(`window.__helmQuitHud && window.__helmQuitHud.restart(${Math.max(0, Math.round(durationMs))})`) : undefined))
      .catch(() => undefined)
      .then(() => { if (live()) win.showInactive(); });
  }

  hide(): void {
    this.seq++;
    const win = this.handle?.win;
    if (!win || win.isDestroyed()) return;
    try { if (win.isVisible()) win.hide(); } catch { /* ignore */ }
    const delay = this.opts.idleDestroyMs ?? DEFAULT_QUIT_HUD_IDLE_DESTROY_MS;
    if (delay > 0 && !this.disposed) {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      const token = this.seq;
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined;
        if (this.disposed || this.seq !== token) return;
        const target = this.handle?.win;
        this.handle = undefined;
        if (target && !target.isDestroyed()) {
          try { target.destroy(); } catch { /* ignore */ }
        }
      }, delay);
      this.idleTimer.unref?.();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.seq++;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const win = this.handle?.win;
    this.handle = undefined;
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch { /* ignore */ }
    }
  }

  private ensureWindow(bounds: Rect | undefined): QuitHudWindowHandle | undefined {
    if (this.handle && !this.handle.win.isDestroyed()) return this.handle;
    try {
      const handle = (this.opts.createWindow ?? createQuitHudWindow)(bounds ?? quitHudBounds({ x: 0, y: 0, width: 800, height: 600 }));
      this.handle = handle;
      // A page that never loads: drop the window so the next ⌘Q builds a fresh one.
      handle.ready.catch((error: unknown) => {
        diag.warn("app", "quit guard HUD failed to load", { error: error instanceof Error ? error.message : String(error) });
        if (this.handle !== handle) return;
        this.handle = undefined;
        if (!handle.win.isDestroyed()) {
          try { handle.win.destroy(); } catch { /* ignore */ }
        }
      });
      return handle;
    } catch (error) {
      diag.warn("app", "quit guard HUD could not be created", { error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }
}

/** A frameless, transparent, non-activating, click-through panel above every window (and fullscreen Spaces). */
export function createQuitHudWindow(bounds: Rect, appRoot?: string): QuitHudWindowHandle {
  const mac = process.platform === "darwin";
  const win = new BrowserWindow({
    ...bounds,
    ...(mac ? { type: "panel" as const } : {}),
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    closable: false,
    fullscreenable: false,
    focusable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // The page restarts its progress bar while hidden, just before it is shown.
      backgroundThrottling: false,
    },
  });
  // Before the first `showInactive()`: Electron 45 panels otherwise activate Helm on macOS 26+ (`mac-panel.ts`).
  preventPanelActivation(win, { appRoot });
  try { win.setIgnoreMouseEvents(true); } catch { /* ignore */ }
  try { win.setAlwaysOnTop(true, "screen-saver"); } catch { /* linux/win fallback */ }
  if (mac) {
    // `skipTransformProcessType`: keep Helm in the Dock and ⌘Tab.
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch { /* ignore */ }
  }
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const ready = win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildQuitHudHtml())}`);
  return { win, ready };
}

// --- Wiring --------------------------------------------------------------------------------------

export interface CreateQuitGuardOptions<W extends HudAnchorWindow> {
  userDataDir: string;
  appRoot?: string;
  onQuit(): void;
  /** Fallback anchors after the menu's target window, most preferred first (focused window, main window). */
  fallbackWindows(): ReadonlyArray<W | null | undefined>;
}

/** The quit guard as `main.ts` uses it: file-backed preference + Electron HUD. */
export function createQuitGuard<W extends HudAnchorWindow>(opts: CreateQuitGuardOptions<W>): QuitGuardController<W> {
  const hud = new QuitGuardHud<W>({
    anchor: (target) => hudAnchorRect([target, ...opts.fallbackWindows()], () => screen.getPrimaryDisplay().workArea),
    createWindow: (bounds) => createQuitHudWindow(bounds, opts.appRoot),
  });
  return new QuitGuardController<W>({
    store: fileQuitGuardStore(opts.userDataDir),
    onQuit: opts.onQuit,
    onShowToast: (target, durationMs) => hud.show(target, durationMs),
    onHideToast: () => hud.hide(),
    onDispose: () => hud.dispose(),
  });
}
