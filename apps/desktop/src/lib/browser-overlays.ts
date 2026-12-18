/**
 * Floating browser chrome over Helm Desktop's native tab viewport (Electron-free; shared by the
 * shell renderer and the main process).
 *
 * A native `WebContentsView` always paints above the shell's DOM, so shell popovers laid over the
 * page (Omnibox suggestions, Find, the agent status pill) would be hidden behind it. Laying them out
 * in-flow instead shifted the page every time one appeared. In Helm Desktop they are rendered
 * into small transparent overlay `WebContentsView`s stacked above every tab (see
 * `electron/chrome-overlay.ts`), positioned from the shell's layout. The shell keeps owning the
 * state and logic; an overlay is a remote rendering surface that reports user actions back.
 * Without a native overlay API, the same components render as `position: absolute` DOM popovers.
 * Either way, nothing is ever laid out in-flow above the page: zero layout shift.
 */

export type OverlaySlot = "omnibox" | "find" | "status";
export const OVERLAY_SLOTS: readonly OverlaySlot[] = ["omnibox", "find", "status"];
/** Slots that take real keyboard focus (Find has its own input). The others never keep focus. */
export const FOCUSABLE_OVERLAY_SLOTS: ReadonlySet<OverlaySlot> = new Set<OverlaySlot>(["find"]);

export interface OverlayRect { x: number; y: number; width: number; height: number }

/** Resolved Helm theme colors, so overlay cards match the shell's active light / dark theme exactly. */
export interface OverlayTheme {
  dark: boolean;
  raised: string; line: string; line2: string; fg: string; fg2: string; fg3: string;
  hover: string; active: string; field: string; info: string; infoSoft: string; warn: string; warnSoft: string; bad: string;
}

export const FALLBACK_OVERLAY_THEME: OverlayTheme = {
  dark: true,
  raised: "#171a22", line: "rgb(255 255 255 / 0.07)", line2: "rgb(255 255 255 / 0.12)", fg: "#f3f4f6", fg2: "#9ba1ae", fg3: "#5f6675",
  hover: "#1a1e27", active: "#20242e", field: "rgb(255 255 255 / 0.035)", info: "#38bdf8", infoSoft: "rgb(56 189 248 / 0.1)",
  warn: "#fbbf24", warnSoft: "rgb(251 191 36 / 0.1)", bad: "#fb7185",
};

export interface OmniboxOverlayItem { kind: "search" | "bookmark" | "history" | "tab" | "url"; title: string; url: string }
export interface OmniboxOverlayState { kind: "omnibox"; items: OmniboxOverlayItem[]; selected: number }
export interface FindOverlayState { kind: "find"; query: string; matchCase: boolean; count: string; noMatches: boolean; mod: string }
export interface StatusOverlayState { kind: "status"; paused: boolean; busy: boolean }
export type OverlayState = OmniboxOverlayState | FindOverlayState | StatusOverlayState;

/** Shell → main: show (with bounds + state) or hide one overlay slot. */
export type DesktopOverlayInput =
  | { slot: OverlaySlot; visible: false }
  | {
    slot: OverlaySlot; visible: true; bounds: OverlayRect; state: OverlayState; theme?: OverlayTheme;
    /** Bumped to (re)focus a focusable slot, e.g. on every ⌘F. Unchanged tokens never move focus. */
    focusToken?: number;
  };

export type OmniboxOverlayAction = { type: "pick"; index: number } | { type: "hover"; index: number };
export type FindOverlayAction =
  | { type: "query"; value: string } | { type: "next" } | { type: "prev" } | { type: "match-case" } | { type: "close" };
export type StatusOverlayAction = { type: "toggle" };
export type OverlayAction = OmniboxOverlayAction | FindOverlayAction | StatusOverlayAction;
/** Main → shell: a user action inside an overlay. */
export interface DesktopOverlayActionEvent { slot: OverlaySlot; action: OverlayAction }

export const isOverlaySlot = (value: unknown): value is OverlaySlot =>
  typeof value === "string" && (OVERLAY_SLOTS as readonly string[]).includes(value);

const MAX_QUERY = 1000;
const MAX_ITEMS = 20;

/** Validate an action reported by an overlay page (untrusted input: only well-formed actions for that slot pass). */
export function parseOverlayAction(slot: OverlaySlot, raw: unknown): OverlayAction | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const action = raw as { type?: unknown; index?: unknown; value?: unknown };
  if (slot === "omnibox") {
    if ((action.type === "pick" || action.type === "hover") && Number.isInteger(action.index)
      && (action.index as number) >= 0 && (action.index as number) < MAX_ITEMS) {
      return { type: action.type, index: action.index as number };
    }
    return undefined;
  }
  if (slot === "find") {
    if (action.type === "query" && typeof action.value === "string") return { type: "query", value: action.value.slice(0, MAX_QUERY) };
    if (action.type === "next" || action.type === "prev" || action.type === "match-case" || action.type === "close") return { type: action.type };
    return undefined;
  }
  return action.type === "toggle" ? { type: "toggle" } : undefined;
}

/* ------------------------------- geometry -------------------------------- */

/** Transparent margin around every overlay card, so its rounded corners and shadow aren't clipped. */
export const OVERLAY_SHADOW_PAD = 8;
/** The Omnibox view's top margin is small, so its transparent edge never covers (and eats clicks on) the address field. */
export const OMNIBOX_TOP_PAD = 2;
export const OMNIBOX_ROW_HEIGHT = 30;
export const OMNIBOX_LIST_PAD = 4;
export const FIND_CARD = { width: 392, height: 42, inset: 10 } as const;
export const STATUS_CARD = { width: 440, height: 36, inset: 8 } as const;

const round = (rect: OverlayRect): OverlayRect => ({
  x: Math.round(rect.x), y: Math.round(rect.y), width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)),
});
const pad = (card: OverlayRect, p = OVERLAY_SHADOW_PAD, top = p): OverlayRect =>
  round({ x: card.x - p, y: card.y - top, width: card.width + 2 * p, height: card.height + top + p });

/** Card rect (inside the padded view) for Omnibox suggestions: directly beneath the address field, same width. */
export function omniboxCardRect(anchor: OverlayRect, count: number): OverlayRect {
  const rows = Math.max(0, Math.min(count, MAX_ITEMS));
  return { x: anchor.x, y: anchor.y + anchor.height + 4, width: anchor.width, height: rows * OMNIBOX_ROW_HEIGHT + 2 * OMNIBOX_LIST_PAD };
}
export const omniboxOverlayBounds = (anchor: OverlayRect, count: number): OverlayRect =>
  pad(omniboxCardRect(anchor, count), OVERLAY_SHADOW_PAD, OMNIBOX_TOP_PAD);

/** Chrome-style Find card floating at the top-right of the page viewport. */
export function findCardRect(stage: OverlayRect): OverlayRect {
  const width = Math.max(1, Math.min(FIND_CARD.width, stage.width - 2 * FIND_CARD.inset));
  return { x: stage.x + stage.width - FIND_CARD.inset - width, y: stage.y + FIND_CARD.inset, width, height: FIND_CARD.height };
}
export const findOverlayBounds = (stage: OverlayRect): OverlayRect => pad(findCardRect(stage));

/** Compact agent / takeover pill floating at the top-center of the page viewport. */
export function statusCardRect(stage: OverlayRect): OverlayRect {
  const width = Math.max(1, Math.min(STATUS_CARD.width, stage.width - 2 * STATUS_CARD.inset));
  return { x: stage.x + (stage.width - width) / 2, y: stage.y + STATUS_CARD.inset, width, height: STATUS_CARD.height };
}
export const statusOverlayBounds = (stage: OverlayRect): OverlayRect => pad(statusCardRect(stage));

/** Keep an overlay inside the window's content area (never negative, never past the right / bottom edge). */
export function clampOverlayBounds(rect: OverlayRect, window?: { width: number; height: number }): OverlayRect {
  let { x, y, width, height } = round(rect);
  x = Math.max(0, x);
  y = Math.max(0, y);
  if (window && window.width > 0 && window.height > 0) {
    width = Math.max(1, Math.min(width, window.width - x));
    height = Math.max(1, Math.min(height, window.height - y));
  }
  return { x, y, width, height };
}

/* ---------------------------- tab context menu ---------------------------- */

export type TabMenuAction =
  | "reload" | "duplicate" | "pin" | "mute" | "sleep" | "copy" | "close" | "close-others" | "close-right" | "reopen";
export const TAB_MENU_ACTIONS: readonly TabMenuAction[] = [
  "reload", "duplicate", "pin", "mute", "sleep", "copy", "close", "close-others", "close-right", "reopen",
];
export const isTabMenuAction = (value: unknown): value is TabMenuAction =>
  typeof value === "string" && (TAB_MENU_ACTIONS as readonly string[]).includes(value);

export type TabMenuEntry = { type: "item"; action: TabMenuAction; label: string; enabled: boolean } | { type: "separator" };

/** One model for the tab right-click menu: rendered as a native OS menu in Helm Desktop, a DOM popover otherwise. */
export function tabContextMenuItems(input: {
  pinned: boolean; muted: boolean; url: string; hasOthers: boolean; hasRight: boolean; canReopen: boolean;
  /** When provided, adds a "Put tab to sleep" action (enabled when true, disabled when already sleeping or visible). */
  canSleep?: boolean;
}): TabMenuEntry[] {
  const item = (action: TabMenuAction, label: string, enabled = true): TabMenuEntry => ({ type: "item", action, label, enabled });
  const copyable = !!input.url && input.url !== "about:blank";
  return [
    item("reload", "Reload"),
    item("duplicate", "Duplicate"),
    item("pin", input.pinned ? "Unpin tab" : "Pin tab"),
    item("mute", input.muted ? "Unmute site" : "Mute site"),
    ...(input.canSleep !== undefined ? [item("sleep", "Put tab to sleep", input.canSleep)] : []),
    item("copy", "Copy URL", copyable),
    { type: "separator" },
    item("close", "Close tab"),
    item("close-others", "Close other tabs", input.hasOthers),
    item("close-right", "Close tabs to the right", input.hasRight),
    { type: "separator" },
    item("reopen", "Reopen closed tab", input.canReopen),
  ];
}

/* --------------------------------- theme ---------------------------------- */

/** Read the shell's live theme tokens (renderer only); falls back to the dark palette elsewhere. */
export function readOverlayTheme(): OverlayTheme {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return FALLBACK_OVERLAY_THEME;
  const style = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const f = FALLBACK_OVERLAY_THEME;
  const dark = document.documentElement.dataset.theme !== "light";
  return {
    dark,
    raised: v("--c-raised", f.raised), line: v("--c-line", f.line), line2: v("--c-line-2", f.line2), fg: v("--c-fg", f.fg),
    fg2: v("--c-fg-2", f.fg2), fg3: v("--c-fg-3", f.fg3), hover: v("--c-hover", f.hover), active: v("--c-active", f.active),
    field: v("--c-field", f.field), info: v("--c-info", f.info), infoSoft: v("--c-info-soft", f.infoSoft),
    warn: v("--c-warn", f.warn), warnSoft: v("--c-warn-soft", f.warnSoft), bad: v("--c-bad", f.bad),
  };
}
