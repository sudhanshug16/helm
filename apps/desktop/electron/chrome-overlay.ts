/**
 * Floating browser chrome overlays for Helm Desktop: one small transparent `WebContentsView` per
 * slot (Omnibox suggestions, Find card, agent status pill), kept on top of every tab view.
 *
 * Electron-free so it can be unit-tested: the caller ({@link BrowserManager}) supplies the view
 * factory and window hooks. Rules:
 * - Showing / moving / updating an overlay never focuses it (the shell's Address Bar keeps typing
 *   focus while suggestions update). Only focusable slots (Find) take focus, and only when the
 *   shell bumps `focusToken`.
 * - An overlay document is loaded while its view is detached, and the view is attached only once
 *   loaded: Electron focuses any *attached* view that loads a page (even a hidden one), which would
 *   steal typing focus from the Address Bar. `prewarm()` loads every slot up front.
 * - Overlays are re-attached (raised) on every show and whenever a tab view is added, so a newly
 *   created tab can never paint over them.
 * - Hiding an overlay that holds keyboard focus hands focus back via `onFocusedHide`.
 */
import {
  FOCUSABLE_OVERLAY_SLOTS, clampOverlayBounds, isOverlaySlot,
  type DesktopOverlayInput, type OverlayRect, type OverlaySlot,
} from "../src/lib/browser-overlays";

/** Minimal `WebContentsView` surface used here (a real view satisfies it). */
export interface OverlayView {
  webContents: {
    send(channel: string, payload: unknown): void;
    focus(): void;
    isFocused(): boolean;
    isDestroyed(): boolean;
    close?(): void;
  };
  setBounds(rect: OverlayRect): void;
  setVisible(visible: boolean): void;
}

export interface ChromeOverlayPorts {
  /** Create the slot's view and start loading the overlay document (called lazily, once per slot). */
  createView(slot: OverlaySlot, onLoaded: () => void): OverlayView;
  /** Add (or re-add, which raises) the view as the topmost child of the window's content view. */
  attach(view: OverlayView): void;
  detach(view: OverlayView): void;
  /** Window content size for clamping, when known. */
  windowSize(): { width: number; height: number } | undefined;
  /** State channel the overlay preload listens on. */
  stateChannel: string;
  /** A focusable overlay was focused on request (`focusToken` changed). */
  onFocusRequested?(slot: OverlaySlot, view: OverlayView): void;
  /** An overlay holding keyboard focus is being hidden: move focus somewhere sensible. */
  onFocusedHide?(slot: OverlaySlot, view: OverlayView): void;
  /** Destroy a hidden overlay view after this many idle ms (0 / omitted = keep warm). */
  idleDestroyMs?: number;
}

interface SlotEntry {
  view: OverlayView;
  loaded: boolean;
  /** Attached + shown. */
  visible: boolean;
  /** The shell wants it shown (applied once the document has loaded). */
  wanted: boolean;
  /** Latest requested placement / state / focus token. */
  target?: { bounds: OverlayRect; payload: unknown; focusToken?: number };
  focusToken?: number;
  bounds?: OverlayRect;
  idleTimer?: ReturnType<typeof setTimeout>;
}

export class ChromeOverlays {
  private readonly slots = new Map<OverlaySlot, SlotEntry>();
  private disposed = false;

  constructor(private readonly ports: ChromeOverlayPorts) {}

  /** Apply one shell request: hide the slot, or show it at `bounds` with `state`. */
  update(input: DesktopOverlayInput): void {
    if (this.disposed || !input || !isOverlaySlot(input.slot)) return;
    if (!input.visible) {
      this.hide(input.slot);
      return;
    }
    if (!input.bounds || !input.state || input.state.kind !== input.slot) return;
    const entry = this.ensure(input.slot);
    if (!entry || entry.view.webContents.isDestroyed()) return;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.wanted = true;
    entry.target = {
      bounds: clampOverlayBounds(input.bounds, this.ports.windowSize()),
      payload: { state: input.state, theme: input.theme, focusToken: input.focusToken },
      focusToken: input.focusToken,
    };
    if (entry.loaded) this.apply(input.slot, entry);
  }

  /** Create + load every slot's (detached) view ahead of time, so the first show is instant. */
  prewarm(slots: readonly OverlaySlot[]): void {
    if (this.disposed) return;
    for (const slot of slots) if (isOverlaySlot(slot)) this.ensure(slot);
  }

  hide(slot: OverlaySlot): void {
    const entry = this.slots.get(slot);
    if (!entry) return;
    entry.wanted = false;
    if (entry.visible) {
      entry.visible = false;
      const focused = !entry.view.webContents.isDestroyed() && entry.view.webContents.isFocused();
      entry.view.setVisible(false);
      // A later show with the same token (e.g. re-opening Find) must focus again.
      entry.focusToken = undefined;
      if (focused) this.ports.onFocusedHide?.(slot, entry.view);
    }
    this.scheduleIdleDestroy(slot, entry);
  }

  private scheduleIdleDestroy(slot: OverlaySlot, entry: SlotEntry): void {
    const delay = this.ports.idleDestroyMs;
    if (!delay || delay <= 0 || this.disposed) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (this.disposed || this.slots.get(slot) !== entry || entry.wanted || entry.visible) return;
      this.slots.delete(slot);
      try { this.ports.detach(entry.view); } catch { /* window closing */ }
      try { if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close?.(); } catch { /* already gone */ }
    }, delay);
    entry.idleTimer.unref?.();
  }

  hideAll(): void {
    for (const slot of this.slots.keys()) this.hide(slot);
  }

  /** Re-stack every visible overlay above all other child views (call after adding a tab view). */
  raise(): void {
    if (this.disposed) return;
    for (const entry of this.slots.values()) {
      if (entry.visible) this.ports.attach(entry.view);
    }
  }

  /** Which slot a webContents belongs to (validates the sender of overlay IPC). */
  slotFor(contents: unknown): OverlaySlot | undefined {
    for (const [slot, entry] of this.slots) {
      if (entry.view.webContents === contents) return slot;
    }
    return undefined;
  }

  isVisible(slot: OverlaySlot): boolean {
    return !!this.slots.get(slot)?.visible;
  }

  viewFor(slot: OverlaySlot): OverlayView | undefined {
    return this.slots.get(slot)?.view;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.slots.values()) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      try { this.ports.detach(entry.view); } catch { /* window closing */ }
      try { if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close?.(); } catch { /* already gone */ }
    }
    this.slots.clear();
  }

  /** Place, show (attach on top), send state, and focus when a new token asks for it. */
  private apply(slot: OverlaySlot, entry: SlotEntry): void {
    const target = entry.target;
    if (!target || !entry.wanted || entry.view.webContents.isDestroyed()) return;
    const { bounds } = target;
    const moved = !entry.bounds || entry.bounds.x !== bounds.x || entry.bounds.y !== bounds.y
      || entry.bounds.width !== bounds.width || entry.bounds.height !== bounds.height;
    if (moved) {
      entry.view.setBounds(bounds);
      entry.bounds = bounds;
    }
    if (!entry.visible) {
      this.ports.attach(entry.view);
      entry.view.setVisible(true);
      entry.visible = true;
    }
    this.send(entry, target.payload);
    const wantsFocus = FOCUSABLE_OVERLAY_SLOTS.has(slot) && typeof target.focusToken === "number"
      && target.focusToken !== entry.focusToken;
    if (wantsFocus) {
      entry.focusToken = target.focusToken;
      entry.view.webContents.focus();
      this.ports.onFocusRequested?.(slot, entry.view);
    }
  }

  private ensure(slot: OverlaySlot): SlotEntry | undefined {
    const existing = this.slots.get(slot);
    if (existing && !existing.view.webContents.isDestroyed()) return existing;
    let entry: SlotEntry | undefined;
    // Created detached (never attached before its document has loaded: see the class docs).
    const view = this.ports.createView(slot, () => {
      if (!entry || this.disposed || entry.loaded) return;
      entry.loaded = true;
      this.apply(slot, entry);
    });
    entry = { view, loaded: false, visible: false, wanted: false };
    view.setVisible(false);
    this.slots.set(slot, entry);
    return entry;
  }

  private send(entry: SlotEntry, payload: unknown): void {
    if (entry.view.webContents.isDestroyed()) return;
    try { entry.view.webContents.send(this.ports.stateChannel, payload); } catch { /* closing */ }
  }
}
