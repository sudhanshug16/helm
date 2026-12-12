/**
 * Page-visible focus state for embedded tab `WebContentsView`s.
 *
 * Why this exists: a Web App such as Slack does not send a desktop notification for a message in
 * the channel that is open, as long as the page believes it is focused (`document.hasFocus()` and
 * the `window` `focus` / `blur` events). A tab is laid over Helm's shell inside a `BrowserWindow`,
 * or sits alone in a pop-out window. Whether Chromium tells the page that its host window lost OS
 * focus, or that the view was hidden, depends on the platform. On Linux/X11, Electron 45 does it
 * natively. On macOS the page can keep believing it is focused while Helm is behind another app.
 *
 * Helm therefore decides, in the main process, whether each tab's page is really focused:
 *
 *   focused = host window is focused (key) && host window is shown (not minimized / hidden)
 *             && the tab is the one on screen in that window && its webContents holds focus
 *
 * It pushes that boolean to the tab's preload. The page bridge below combines it with Chromium's
 * own state:
 * - `document.hasFocus()` returns `false` while Helm says unfocused. Otherwise it returns the real
 *   `Document.prototype.hasFocus()`.
 * - It dispatches a single non-bubbling `window` `blur` / `focus` only when the page's last observed
 *   state disagrees with the combined state. A native event that repeats what the page already saw,
 *   or a native `focus` that arrives while Helm says unfocused, is stopped before page listeners
 *   run. The page therefore never sees two `blur`s (or two `focus`es) in a row.
 *
 * This file never moves keyboard focus and never touches `FocusController`.
 */

/** Everything the main process knows about one tab's focus at a given moment. */
export interface TabFocusInputs {
  /** The OS window hosting the tab (main window, or the tab's pop-out window) is key / focused. */
  hostFocused: boolean;
  /** The host window is on screen: not minimized and not hidden. */
  hostShown: boolean;
  /** The tab's view is the one on screen in its host window (`setVisible(true)`, not covered by a shell view). */
  tabShown: boolean;
  /** The tab's webContents holds keyboard focus inside the host window (not the shell, another view, or an overlay). */
  tabHasFocus: boolean;
}

/** Whether a tab's page should observe itself as focused. */
export function computeTabFocused(inputs: TabFocusInputs): boolean {
  return inputs.hostFocused && inputs.hostShown && inputs.tabShown && inputs.tabHasFocus;
}

export interface TabFocusTrackerOptions {
  /**
   * Pushes of "unfocused" wait this long, and a "focused" in the meantime cancels them. This absorbs
   * the brief blur-then-focus Chromium does to a focused tab's webContents on reload / navigation.
   * Without it, the page would see a `blur` + `focus` pair it never sees natively (measured in
   * Electron 45). "Focused" is always pushed at once. 0 pushes "unfocused" synchronously too.
   */
  unfocusDelayMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Tracks the focus state last told to each tab's page and pushes only real changes.
 * `send` delivers the boolean to the tab's preload (IPC in production).
 */
export class TabFocusTracker {
  private readonly last = new Map<number, boolean>();
  private readonly pendingUnfocus = new Map<number, unknown>();
  private readonly unfocusDelayMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly send: (tabId: number, focused: boolean) => void, opts: TabFocusTrackerOptions = {}) {
    this.unfocusDelayMs = opts.unfocusDelayMs ?? 0;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** A tab's page is starting (preload asks synchronously). Records and returns the state without pushing it. */
  initial(tabId: number, inputs: TabFocusInputs): boolean {
    const focused = computeTabFocused(inputs);
    this.cancelUnfocus(tabId);
    this.last.set(tabId, focused);
    return focused;
  }

  /**
   * Recompute a tab's state and push it when it changed. With `force`, the state is pushed even when
   * unchanged. Use that after a document load, in case a push raced with a navigation and went to the
   * old document. The page bridge ignores repeated values.
   */
  sync(tabId: number, inputs: TabFocusInputs, force = false): boolean {
    const focused = computeTabFocused(inputs);
    if (focused) {
      this.cancelUnfocus(tabId);
      if (force || this.last.get(tabId) !== true) this.push(tabId, true);
      return true;
    }
    if (this.last.get(tabId) === false) {
      this.cancelUnfocus(tabId);
      if (force) this.push(tabId, false);
      return false;
    }
    if (this.unfocusDelayMs <= 0) {
      this.push(tabId, false);
    } else if (!this.pendingUnfocus.has(tabId)) {
      this.pendingUnfocus.set(tabId, this.setTimer(() => {
        this.pendingUnfocus.delete(tabId);
        this.push(tabId, false);
      }, this.unfocusDelayMs));
    }
    return false;
  }

  /** The state last given to a tab's page (undefined before its first `initial` / `sync`). */
  get(tabId: number): boolean | undefined {
    return this.last.get(tabId);
  }

  forget(tabId: number): void {
    this.cancelUnfocus(tabId);
    this.last.delete(tabId);
  }

  dispose(): void {
    for (const timer of this.pendingUnfocus.values()) this.clearTimer(timer);
    this.pendingUnfocus.clear();
  }

  private push(tabId: number, focused: boolean): void {
    this.last.set(tabId, focused);
    this.send(tabId, focused);
  }

  private cancelUnfocus(tabId: number): void {
    const timer = this.pendingUnfocus.get(tabId);
    if (timer === undefined) return;
    this.clearTimer(timer);
    this.pendingUnfocus.delete(tabId);
  }
}

/** Event names the isolated preload dispatches on `window` to update the main-world bridge. */
export function tabFocusEventNames(base: string): { focused: string; unfocused: string } {
  return { focused: `${base}:focused`, unfocused: `${base}:unfocused` };
}

/**
 * Page (main-world) side. Runs before any page script. It is serialized with `Function.prototype.toString`,
 * so it must stay self-contained and plain ASCII (see `tabFocusBridgeScript`).
 *
 * @param win the page's `window`
 * @param initialFocused Helm's focus state when the document starts
 * @param eventBase nonce-scoped base name of the update events (see `tabFocusEventNames`)
 * @param isNative decides whether a `window` focus/blur came from the browser. Defaults to `isTrusted`.
 *   Tests inject it because `isTrusted` cannot be faked.
 */
export function installTabFocusBridge(
  win: Window & typeof globalThis,
  initialFocused: boolean,
  eventBase: string,
  isNative?: (event: Event) => boolean,
): void {
  const flagged = win as unknown as { __helmFocusBridge?: boolean };
  if (flagged.__helmFocusBridge) return;
  const proto = win.Document && win.Document.prototype;
  const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, "hasFocus") : undefined;
  const nativeHasFocus = descriptor && descriptor.value;
  if (typeof nativeHasFocus !== "function") return;
  flagged.__helmFocusBridge = true;

  const native = isNative || ((event: Event) => event.isTrusted);
  const doc = win.document;
  let helmFocused = !!initialFocused;
  const nativeFocused = (): boolean => {
    try { return !!nativeHasFocus.call(doc); } catch { return false; }
  };
  // What the page believes right now: its scripts start from `document.hasFocus()`, then follow the
  // `window` focus / blur events it receives.
  let observed = helmFocused && nativeFocused();
  let dispatching = false;

  const hasFocus = function hasFocus(this: Document): boolean {
    if (!helmFocused) return false;
    return !!nativeHasFocus.call(this);
  };
  try {
    Object.defineProperty(proto, "hasFocus", {
      value: hasFocus,
      writable: descriptor!.writable !== false,
      enumerable: !!descriptor!.enumerable,
      configurable: true,
    });
  } catch {
    return;
  }

  const fire = (type: "focus" | "blur") => {
    observed = type === "focus";
    const Ctor = typeof win.FocusEvent === "function" ? win.FocusEvent : win.Event;
    dispatching = true;
    try {
      win.dispatchEvent(new Ctor(type, { bubbles: false, cancelable: false }));
    } finally {
      dispatching = false;
    }
  };

  // Capture listeners on `window`, added before any page script. At the target, capture listeners
  // run first, so this one runs before every page listener and can stop a redundant native event.
  // Element focus events also pass through `window` during capture. They are not ours to touch.
  win.addEventListener("focus", (event) => {
    if (dispatching || event.target !== win || !native(event)) return;
    if (observed || !helmFocused) {
      // Already observed as focused, or Helm says another window / view owns focus: a native `focus`
      // here would be a duplicate or false. It is replayed as a synthetic `focus` when Helm agrees.
      event.stopImmediatePropagation();
      return;
    }
    observed = true;
  }, true);
  win.addEventListener("blur", (event) => {
    if (dispatching || event.target !== win || !native(event)) return;
    if (!observed) {
      // Helm already delivered this blur: drop the native duplicate.
      event.stopImmediatePropagation();
      return;
    }
    observed = false;
  }, true);

  const update = (next: boolean) => {
    if (helmFocused === next) return;
    helmFocused = next;
    if (!next) {
      if (observed) fire("blur");
    } else if (!observed && nativeFocused()) {
      // If Chromium has not focused the page yet, its own `focus` event follows and passes through.
      fire("focus");
    }
  };
  win.addEventListener(eventBase + ":focused", () => update(true));
  win.addEventListener(eventBase + ":unfocused", () => update(false));
}

/** The main-world script for a tab page: installs the bridge with Helm's current focus state. */
export function tabFocusBridgeScript(initialFocused: boolean, eventBase: string): string {
  return `(${installTabFocusBridge.toString()})(window, ${initialFocused ? "true" : "false"}, ${JSON.stringify(eventBase)});`;
}
