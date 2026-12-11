/**
 * Keyboard-focus ownership between a window's own ("shell") webContents and the embedded tab
 * `WebContentsView` laid over it.
 *
 * Why this exists: when a `BrowserWindow` becomes key again (⌘Tab, clicking the window, the Dock
 * icon, `win.focus()`), Electron runs `webContents.RestoreFocus()` on the window's *own*
 * webContents, and AppKit may run another responder pass shortly after. Both hand OS focus to the
 * shell renderer, which then re-focuses its stale `document.activeElement` (e.g. the sidebar
 * button last clicked to open Slack). A fixed-delay "focus the tab again" timer loses that race
 * whenever the late shell focus lands after the timer.
 *
 * Rule used here instead of timing guesses: shell focus is *intentional* only when there is
 * evidence of it — real user input on the shell webContents (mouse down / touch via `input-event`,
 * a non-modifier key via `before-input-event`, which unlike `input-event` reports the key) or an
 * explicit `focusShell()` hand-off by Helm itself (⌘P / ⌘J / ⌘L / ⌘F from inside a tab). Any
 * other shell focus while the tab owns focus is OS window-activation noise and is pushed back to
 * the tab, whenever it happens. The decision is deferred by `inputGraceMs` because Chromium
 * makes the clicked view first responder (shell `focus`) *before* forwarding the mouse down
 * (`input-event`).
 */

/** Minimal webContents surface the controller needs (a real `WebContents` satisfies it). */
export interface FocusTarget {
  focus(): void;
  isFocused(): boolean;
  isDestroyed(): boolean;
}

export interface FocusControllerPorts {
  /** True when the OS window hosting the shell + tab is alive and key/focused. */
  isWindowFocused(): boolean;
  /** True when the window's own (shell) webContents currently holds keyboard focus. */
  isShellFocused(): boolean;
  /** The tab currently laid over the shell, if any. */
  visibleTab(): FocusTarget | undefined;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (message: string) => void;
}

export interface FocusControllerOptions {
  /** How long to wait for shell input after an unexplained shell focus before reverting it. */
  inputGraceMs?: number;
  /** How long shell input / an explicit hand-off counts as intent for a following shell focus. */
  intentWindowMs?: number;
  /** Re-checks after window activation, for responder passes that emit no shell `focus`. */
  settleChecksMs?: readonly number[];
  /** Loop guard: at most this many automatic restores per `restoreWindowMs`. */
  maxRestores?: number;
  restoreWindowMs?: number;
  /** Start with the tab owning focus (pop-out windows, whose shell has no UI). */
  tabOwnsFocus?: boolean;
}

/** Pointer input types that mean the user is deliberately interacting with the shell UI. */
const POINTER_INTENT = new Set(["mouseDown", "contextMenu", "touchStart", "pointerDown", "gestureTapDown", "gestureTap"]);
const KEY_DOWN = new Set(["rawKeyDown", "keyDown"]);
/** Bare modifier presses (e.g. ⌘ still held from ⌘Tab) are not intent to type in the shell. */
const MODIFIER_KEYS = new Set(["shift", "control", "ctrl", "alt", "altgraph", "option", "meta", "os", "command", "cmd", "super", "hyper", "capslock", "fn", "fnlock"]);

/**
 * Pointer downs always count. Key downs count only when the key is known (`before-input-event`
 * reports it; Electron's `input-event` does not) and is not a bare modifier.
 */
export function isShellIntentInput(input: { type?: string; key?: string }): boolean {
  if (!input.type) return false;
  if (POINTER_INTENT.has(input.type)) return true;
  if (KEY_DOWN.has(input.type)) return !!input.key && !MODIFIER_KEYS.has(input.key.toLowerCase());
  return false;
}

export class FocusController {
  private owned: boolean;
  private intentUntil = 0;
  private pendingRestore?: unknown;
  private readonly settleTimers = new Set<unknown>();
  private restoreLog: number[] = [];
  private disposed = false;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly inputGraceMs: number;
  private readonly intentWindowMs: number;
  private readonly settleChecksMs: readonly number[];
  private readonly maxRestores: number;
  private readonly restoreWindowMs: number;

  constructor(private readonly ports: FocusControllerPorts, opts: FocusControllerOptions = {}) {
    this.now = ports.now ?? Date.now;
    this.setTimer = ports.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = ports.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.inputGraceMs = opts.inputGraceMs ?? 40;
    this.intentWindowMs = opts.intentWindowMs ?? 500;
    this.settleChecksMs = opts.settleChecksMs ?? [50, 250];
    this.maxRestores = opts.maxRestores ?? 4;
    this.restoreWindowMs = opts.restoreWindowMs ?? 1000;
    this.owned = opts.tabOwnsFocus ?? false;
  }

  /** Whether keyboard focus belongs to the visible tab (restored on window activation). */
  get tabOwnsFocus(): boolean {
    return this.owned;
  }

  /* ------------------------------ OS / window ------------------------------ */

  windowBlurred(): void {
    // Ownership is deliberately kept: it is what the next activation restores.
    this.intentUntil = 0;
    this.cancelPending();
  }

  windowFocused(): void {
    if (this.disposed) return;
    this.cancelPending();
    this.restoreLog = [];
    if (!this.owned) return;
    this.focusVisibleTab();
    for (const ms of this.settleChecksMs) {
      const timer = this.setTimer(() => {
        this.settleTimers.delete(timer);
        this.settle();
      }, ms);
      this.settleTimers.add(timer);
    }
  }

  /** The window's own (shell) webContents gained focus. */
  shellFocused(): void {
    if (this.disposed) return;
    if (this.hasIntent()) {
      this.releaseToShell();
      return;
    }
    if (!this.owned || !this.ports.isWindowFocused() || !this.ports.visibleTab()) return;
    // Unexplained: OS activation / responder restore. Revert unless shell input shows up right after.
    this.cancelPending();
    this.pendingRestore = this.setTimer(() => {
      this.pendingRestore = undefined;
      if (this.disposed || !this.owned || this.hasIntent()) return;
      this.restore("shell focus without user input");
    }, this.inputGraceMs);
  }

  /** Real user input reached the shell webContents (`input-event` for pointers, `before-input-event` for keys). */
  shellInput(input: { type?: string; key?: string }): void {
    if (this.disposed || !isShellIntentInput(input)) return;
    this.intentUntil = this.now() + this.intentWindowMs;
    this.releaseToShell();
  }

  /** The visible tab's webContents gained focus (a click into the page, or our own `focus()`). */
  tabFocused(isVisibleTab: boolean): void {
    if (this.disposed || !isVisibleTab) return;
    this.owned = true;
    this.intentUntil = 0;
    this.cancelPending();
  }

  /* --------------------------- Helm-driven moves --------------------------- */

  /** Hand keyboard focus to the shell on purpose (palette, drawer, address bar, find…). Caller focuses the shell next. */
  focusShell(): void {
    if (this.disposed) return;
    this.intentUntil = this.now() + this.intentWindowMs;
    this.releaseToShell();
  }

  /** Give the visible tab keyboard focus now (if the window is focused) and on every later activation. */
  focusTab(): void {
    if (this.disposed) return;
    this.owned = true;
    this.intentUntil = 0;
    this.cancelPending();
    this.focusVisibleTab();
  }

  /** Mark the tab as owning focus without focusing it yet (e.g. before `win.focus()` activates the window). */
  claimForTab(): void {
    if (this.disposed) return;
    this.owned = true;
    this.intentUntil = 0;
  }

  /** The visible tab was hidden / replaced by a shell view: the shell owns focus from now on. */
  releaseToShell(): void {
    this.owned = false;
    this.cancelPending();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelPending();
  }

  /* -------------------------------- internals ------------------------------- */

  private hasIntent(): boolean {
    return this.intentUntil > 0 && this.now() <= this.intentUntil;
  }

  private cancelPending(): void {
    if (this.pendingRestore !== undefined) this.clearTimer(this.pendingRestore);
    this.pendingRestore = undefined;
    for (const timer of this.settleTimers) this.clearTimer(timer);
    this.settleTimers.clear();
  }

  /** Post-activation check: the tab should hold focus unless the user clearly moved to the shell. */
  private settle(): void {
    if (this.disposed || !this.owned || this.hasIntent()) return;
    const tab = this.ports.visibleTab();
    if (!tab || tab.isDestroyed() || !this.ports.isWindowFocused()) return;
    if (tab.isFocused() && !this.ports.isShellFocused()) return;
    this.restore("post-activation settle");
  }

  private restore(reason: string): void {
    const now = this.now();
    this.restoreLog = this.restoreLog.filter((at) => now - at < this.restoreWindowMs);
    if (this.restoreLog.length >= this.maxRestores) {
      this.ports.log?.(`focus restore suppressed (${reason}): ${this.restoreLog.length} restores in ${this.restoreWindowMs}ms`);
      return;
    }
    this.restoreLog.push(now);
    this.focusVisibleTab();
  }

  private focusVisibleTab(): void {
    if (this.disposed || !this.ports.isWindowFocused()) return;
    const tab = this.ports.visibleTab();
    if (tab && !tab.isDestroyed()) tab.focus();
  }
}
