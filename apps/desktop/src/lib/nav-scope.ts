import type { PodBrowserTab, Thread, ThreadId } from "@helm/protocol";
import { sortTabs } from "./browser";
import { resolveOpenChatTabs } from "./open-chat-tabs";

/**
 * Hierarchical ⌘1–9 / Ctrl+1–9 focus scope.
 *
 * - `"global"`: the number keys target the top-level sidebar items (Apps & Workspace, then Agents).
 * - `"item"`: the number keys are locked onto the tabs of the multi-tab Web App / Browser on screen, or onto
 *   `Chat`'s open horizontal working tabs (matching `ChatTabBar` left-to-right, plus the `New chat` draft tab if open).
 *
 * The store keeps the *requested* scope: entering an item requests `"item"`; double-tapping ⌘ / Ctrl
 * (`NavModifierDoubleTap`) toggles between `"item"` and `"global"` (`nextScopeOnDoubleTap`), and ⌘Esc / Ctrl+Esc
 * requests `"global"`. The *effective* scope is `"item"` only while that request stands AND the item on screen
 * really has ≥ 2 tabs — a single-tab app, Board, or a Chat with 1 open tab always resolve to `"global"`, so the
 * lock can never trap you somewhere there is nothing to switch between.
 *
 * A click locks right away; a ⌘1–9 *jump* onto a Web App / Browser / Chat locks only once ⌘ / Ctrl is released and
 * `SCOPE_LOCK_DEBOUNCE_MS` passes without another jump (`NavScopeLockScheduler`), so ⌘1 → 2 → 3… never gets stuck.
 */
export type NavScope = "global" | "item";

/**
 * The multi-tab item on screen and its targets in canonical tab order (Web App: main tab first; Browser: pinned first;
 * Chat: open horizontal tabs in `ChatTabBar` order, plus an optional trailing `New chat` draft tab).
 */
export type ScopeItem =
  | { kind: "app"; appId: string; tabs: PodBrowserTab[] }
  | { kind: "browser"; tabs: PodBrowserTab[] }
  | { kind: "chat"; tabs: readonly Thread[]; hasDraft?: boolean };

/** What a number key selects inside a locked item: a Web App / Browser tab, an open Chat tab, or the blank `New chat` draft tab. */
export type ScopeTarget =
  | { kind: "tab"; tab: PodBrowserTab }
  | { kind: "thread"; thread: Thread }
  | { kind: "draft" };

export interface NavScopeState {
  section: string;
  activeAppId?: string;
  browserTabs: readonly PodBrowserTab[];
  navScope: NavScope;
  /** A ⌘1–9 jump landed on a Web App / Browser / Chat and the `"item"` lock is waiting on the debounce (see `NavScopeLockScheduler`). */
  navScopeLockPending?: boolean;
  /** Keyboard focus is currently in the sidebar (e.g. after ⌘⌘): ⌘1–9 always targets top-level Workspace items. */
  sidebarFocused?: boolean;
  /** Threads, for the `Chat` scope (horizontal open working tabs in `ChatTabBar`). Missing = none. */
  threads?: readonly Thread[];
  /** Open working chat tab ids in `ChatTabBar` order. Missing = auto-seeded from `threads`. */
  openChatTabs?: readonly ThreadId[];
  /** Currently active chat thread id (ensured present in `resolveOpenChatTabs`). */
  threadId?: ThreadId;
  /** Whether a blank `New chat` draft tab is open at the end of `ChatTabBar`. */
  chatDraft?: boolean;
}

/** Fewest tabs an item needs before ⌘1–9 locks onto it. */
export const MIN_SCOPED_TABS = 2;

/** Highest tab / item a number key can reach. */
export const MAX_SHORTCUT_INDEX = 9;

/** The Web App / Browser / Chat on screen with its ordered targets (undefined for every other section). */
export function scopeItemOf(
  state: Pick<NavScopeState, "section" | "activeAppId" | "browserTabs" | "threads" | "openChatTabs" | "threadId" | "chatDraft">,
): ScopeItem | undefined {
  if (state.section === "app" && state.activeAppId) {
    const appId = state.activeAppId;
    return { kind: "app", appId, tabs: state.browserTabs.filter((tab) => tab.appId === appId) };
  }
  if (state.section === "browser") return { kind: "browser", tabs: sortTabs(state.browserTabs.filter((tab) => !tab.appId)) };
  if (state.section === "agents") {
    const threads = state.threads ?? [];
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    const openIds = resolveOpenChatTabs(state.openChatTabs ?? [], threads, state.threadId, Boolean(state.chatDraft));
    const tabs = openIds.map((id) => byId.get(id)).filter((thread): thread is Thread => !!thread);
    return { kind: "chat", tabs, ...(state.chatDraft && { hasDraft: true }) };
  }
  return undefined;
}

/** The item's number-key targets in horizontal tab order (⌘1 first). */
export function scopeTargets(item: ScopeItem): ScopeTarget[] {
  if (item.kind === "chat") {
    return [
      ...item.tabs.map((thread) => ({ kind: "thread" as const, thread })),
      ...(item.hasDraft ? [{ kind: "draft" as const }] : []),
    ];
  }
  return item.tabs.map((tab) => ({ kind: "tab" as const, tab }));
}

/** How many targets the item has (Chat: open horizontal tabs + optional draft tab). */
export function scopeTargetCount(item: ScopeItem): number {
  return item.kind === "chat" ? item.tabs.length + (item.hasDraft ? 1 : 0) : item.tabs.length;
}

const lockable = (item: ScopeItem | undefined): item is ScopeItem => !!item && scopeTargetCount(item) >= MIN_SCOPED_TABS;

/** What ⌘1–9 targets right now. */
export function effectiveNavScope(state: NavScopeState): NavScope {
  if (state.sidebarFocused || state.navScope !== "item") return "global";
  return lockable(scopeItemOf(state)) ? "item" : "global";
}

/** The locked item, or undefined while the effective scope is global. */
export function lockedScopeItem(state: NavScopeState): ScopeItem | undefined {
  return effectiveNavScope(state) === "item" ? scopeItemOf(state) : undefined;
}

/**
 * Resolve a number key inside the locked item: the target to select (a tab, Chat's main thread or a nested chat),
 * `"noop"` when the number is past the item's last target (strict lock — it never falls through to a global
 * item), or undefined when no item is locked (the caller handles the key globally).
 */
export function resolveScopedNumber(key: string, state: NavScopeState): ScopeTarget | "noop" | undefined {
  const item = lockedScopeItem(state);
  if (!item) return undefined;
  const index = Number(key) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= MAX_SHORTCUT_INDEX) return undefined;
  return scopeTargets(item)[index] ?? "noop";
}

/**
 * ⌘Escape on macOS / Ctrl+Escape elsewhere: step ⌘1–9 up to the global sidebar.
 * Exactly the platform modifier (no Alt / Shift / other modifier), so plain Escape stays with pages,
 * modals, the Find bar and the Command Palette.
 */
export function isScopeStepUpShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey?: boolean },
  mac: boolean,
): boolean {
  if (event.key !== "Escape" || event.altKey || event.shiftKey) return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** Number badge for the n-th (0-based) row of the active scope: `"1"`…`"9"`, nothing past 9. */
export function shortcutBadge(index: number): string | undefined {
  return index >= 0 && index < MAX_SHORTCUT_INDEX ? String(index + 1) : undefined;
}

/** Keycap text for the n-th (0-based) row: `⌘1`…`⌘9` on macOS, `Ctrl+1`…`Ctrl+9` elsewhere (like `stepUpLabel`). */
export function shortcutKeycap(index: number, mod: string): string | undefined {
  const badge = shortcutBadge(index);
  if (!badge) return undefined;
  return mod === "⌘" ? `⌘${badge}` : `${mod}+${badge}`;
}

/** `KeyboardEvent.key` of the ⌘1–9 modifier: `Meta` (⌘) on macOS, `Control` elsewhere. */
export const navModifierKey = (mac: boolean): "Meta" | "Control" => (mac ? "Meta" : "Control");

/**
 * Is the ⌘1–9 modifier held after this key event? Releasing the modifier itself is always `false`; every
 * other event re-syncs from its modifier flag, so a missed keyup can never leave it stuck `true`.
 */
export function navModifierHeldAfter(
  event: { type: string; key: string; metaKey: boolean; ctrlKey: boolean },
  mac: boolean,
): boolean {
  const name = navModifierKey(mac);
  if (event.type === "keyup" && event.key === name) return false;
  return (event.type === "keydown" && event.key === name) || (mac ? event.metaKey : event.ctrlKey);
}

/** How long after ⌘ / Ctrl is released a ⌘1–9 jump onto a multi-tab item waits before locking onto its tabs. */
export const SCOPE_LOCK_DEBOUNCE_MS = 650;

export interface NavScopeLockTimers {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

const realTimers: NavScopeLockTimers = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Debounced `"item"` lock after a ⌘1–9 jump, so holding ⌘ and tapping 1 → 2 → 3 → 4 → 5 zips right past a
 * multi-tab Web App / Browser instead of getting trapped in its tabs:
 *
 * - `request()`: a ⌘1–9 jump landed on a Web App / Browser — the scope stays global and the lock is pending.
 * - While the modifier is held the timer never runs; releasing it starts the `SCOPE_LOCK_DEBOUNCE_MS` countdown.
 * - Re-pressing the modifier pauses the countdown; another ⌘1–9 before it fires is a global jump.
 * - `cancel()`: a click (immediate lock), ⌘Esc (stay global) or a jump elsewhere drops the pending lock.
 * - When the countdown elapses with the lock still pending, `commit()` locks onto the item.
 */
export class NavScopeLockScheduler {
  private pending = false;
  private held = false;
  private timer: unknown = undefined;
  private timers: NavScopeLockTimers;
  private readonly commit: () => void;

  constructor(options: { commit: () => void } & Partial<NavScopeLockTimers>) {
    this.commit = options.commit;
    this.timers = { setTimer: options.setTimer ?? realTimers.setTimer, clearTimer: options.clearTimer ?? realTimers.clearTimer };
  }

  /** Swap the clock (tests); `undefined` restores real timers. Drops any pending lock. */
  useTimers(timers?: NavScopeLockTimers): void {
    this.cancel();
    this.timers = timers ?? realTimers;
  }

  get isPending(): boolean { return this.pending; }
  get isCountingDown(): boolean { return this.timer !== undefined; }

  /** A ⌘1–9 jump landed on a Web App / Browser: lock once the modifier is up and the debounce elapses. */
  request(modHeld: boolean = this.held): void {
    this.held = modHeld;
    this.pending = true;
    this.stopTimer();
    if (!modHeld) this.startTimer();
  }

  /** The ⌘ / Ctrl modifier went down (pause) or up (start the countdown if a lock is pending). */
  setModHeld(held: boolean): void {
    this.held = held;
    if (held) this.stopTimer();
    else if (this.pending && this.timer === undefined) this.startTimer();
  }

  /** Drop the pending lock (click, ⌘Esc, jump elsewhere). */
  cancel(): void {
    this.pending = false;
    this.stopTimer();
  }

  private startTimer(): void {
    this.timer = this.timers.setTimer(() => {
      this.timer = undefined;
      if (!this.pending || this.held) return;
      this.pending = false;
      this.commit();
    }, SCOPE_LOCK_DEBOUNCE_MS);
  }

  private stopTimer(): void {
    if (this.timer === undefined) return;
    this.timers.clearTimer(this.timer);
    this.timer = undefined;
  }
}

/**
 * What the shell highlights:
 * - `"item"`: locked onto a multi-tab item (its sidebar group + the workspace edge light up, its tabs get 1…9).
 * - `"stepped-up"`: ⌘Esc lifted the lock off the multi-tab item still on screen — the whole top-level
 *   sidebar lights up with 1…9, unmistakably.
 * - `"global"`: nothing to lock onto (Board, a single-tab app…), or a ⌘1–9 jump's lock is still pending —
 *   1…9 targets the top-level items.
 */
export type NavScopeDisplay = "item" | "stepped-up" | "global";

export function navScopeDisplay(state: NavScopeState): NavScopeDisplay {
  if (effectiveNavScope(state) === "item") return "item";
  return (state.sidebarFocused || (state.navScope === "global" && !state.navScopeLockPending)) && lockable(scopeItemOf(state)) ? "stepped-up" : "global";
}

/**
 * Target scope when double-tapping ⌘ / Ctrl:
 * - Locked onto a multi-tab item (`"item"`): step OUT to `"global"` (`stepped-up`).
 * - Stepped out on a lockable item (`"stepped-up"`): toggle BACK IN to `"item"`.
 * - Pending lock after a `⌘1–9` jump, or on a non-lockable section (`"global"`): stay `"global"` (cancels pending lock).
 */
export function nextScopeOnDoubleTap(state: NavScopeState): NavScope {
  return navScopeDisplay(state) === "stepped-up" ? "item" : "global";
}

/**
 * The step-up shortcut the UI teaches: double-tapping the ⌘1–9 modifier. ⌘Esc / Ctrl+Esc still work as an alias,
 * but macOS Tahoe's Game Overlay and the Windows Start Menu can take those system-wide.
 */
export const stepUpLabel = (mod: string): string => `double-tap ${mod}`;

/** Longest gap between releasing the 1st bare ⌘ / Ctrl tap and pressing the 2nd for a double-tap. */
export const NAV_DOUBLE_TAP_MS = 350;

/** A key event as the double-tap detector sees it (DOM `KeyboardEvent` or a forwarded native-tab shortcut). */
export interface NavDoubleTapKeyEvent {
  type: string;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
}

/**
 * Double-tap ⌘ (macOS) / Ctrl (elsewhere) detector: tap the bare modifier, then press it again within
 * `NAV_DOUBLE_TAP_MS` of the release. It fires on the 2nd *keydown*, so the user can keep holding the 2nd press
 * and immediately see (and use) the top-level ⌘1–9 keycaps.
 *
 * Only clean bare taps count: any other key (⌘C, ⌘1…), a click, `markChorded()` (a native tab reported its
 * modifier hold was used in a chord), `cancel()` (blur, hidden window, ⌘Esc) or an extra modifier (Shift, Alt…)
 * breaks the sequence, so ⌘C → ⌘V never reads as a double-tap. Auto-repeat presses are ignored.
 */
export class NavModifierDoubleTap {
  private activeClean = false;
  private lastBareReleaseAt: number | undefined = undefined;
  private now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  /** Swap the clock (tests); `undefined` restores `Date.now`. Resets the state. */
  useClock(now?: () => number): void {
    this.cancel();
    this.now = now ?? Date.now;
  }

  /** A clean bare tap was released and the next press within the window would fire. */
  get isArmed(): boolean { return this.lastBareReleaseAt !== undefined; }

  /** Feed a keydown / keyup. Returns true when this keydown completes a double-tap. */
  handle(event: NavDoubleTapKeyEvent, mac: boolean): boolean {
    const modName = navModifierKey(mac);
    if (event.key === modName) {
      if (event.type === "keydown") {
        if (event.repeat) return false;
        const otherMod = mac ? event.ctrlKey : event.metaKey;
        if (event.altKey || event.shiftKey || otherMod) {
          this.markChorded();
          return false;
        }
        const last = this.lastBareReleaseAt;
        this.lastBareReleaseAt = undefined;
        if (last !== undefined && this.now() - last <= NAV_DOUBLE_TAP_MS) {
          // Fired: the rest of this hold is consumed, so its release can't arm a 3rd tap.
          this.activeClean = false;
          return true;
        }
        this.activeClean = true;
        return false;
      }
      if (event.type === "keyup") {
        this.lastBareReleaseAt = this.activeClean ? this.now() : undefined;
        this.activeClean = false;
      }
      return false;
    }
    if (event.type === "keydown") this.markChorded();
    return false;
  }

  /** The current modifier hold was used with another key or a click: it is no longer a bare tap. */
  markChorded(): void {
    this.activeClean = false;
    this.lastBareReleaseAt = undefined;
  }

  /** Drop any partial double-tap (window blur / hidden, pointer down, ⌘Esc). */
  cancel(): void {
    this.activeClean = false;
    this.lastBareReleaseAt = undefined;
  }
}

/**
 * Double-tap ⌘ (macOS) / Ctrl (elsewhere): the primary way to step ⌘1–9 up to the global sidebar (⌘Esc / Ctrl+Esc
 * is an alias that macOS Tahoe's Game Overlay / the Windows Start Menu can steal). Fed by the shell's `trackNavModifier`;
 * shell blur / hidden / pointer down, chorded releases forwarded from native tabs and shortcuts the composer keeps to itself cancel it.
 */
export const navDoubleTap = new NavModifierDoubleTap();
