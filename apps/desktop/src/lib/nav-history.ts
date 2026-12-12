import type { PodBrowserTab } from "@helm/protocol";
import { currentTab } from "./browser";

/**
 * Back / Forward in Helm come in two strictly separate scopes — they never chain into each other:
 *
 * 1. **App stack** (`scope: "app"`): Helm's whole-app navigation history — section, Web App + sub-tab,
 *    Browser tab, Board task, agent + thread, Settings page. The sidebar's ‹ › capsule and ⌘[ / ⌘]
 *    (Ctrl+[ / Ctrl+] elsewhere) always step it, even with a Browser / Web App page focused. It never
 *    touches a page's own history.
 * 2. **Tab history** (`scope: "tab"`): the Chromium page history of the Browser / Web App tab on screen —
 *    the Browser address bar's ← →. A tab-scoped step with nothing left is a no-op; it never falls out
 *    to the app stack.
 *
 * The "contextual" inputs — ⌘← / ⌘→ (Alt+← / Alt+→ elsewhere, outside text fields), BrowserBack /
 * BrowserForward keys, mouse thumb buttons, `app-command`, three-finger swipes — are `scope: "auto"`:
 * tab history while a Browser / Web App page is on screen, the app stack on native views (see `resolveNavScope`).
 *
 * Pure and DOM-free: the shell's store, the Electron main process and the tab preload all share it.
 *
 * App-stack semantics follow browsers and editors:
 * - every navigation anywhere in Helm records a `NavLocation` (consecutive duplicates collapse);
 * - a new navigation after stepping back drops the forward entries;
 * - stepping back / forward skips (and prunes) locations whose target is gone — a closed tab, a deleted
 *   Web App or agent — and degrades a deleted task or thread to its section, so it never lands on a broken screen.
 */

export type NavSection = "app" | "browser" | "board" | "inbox" | "agents" | "macros" | "clips" | "memory" | "settings";
export type NavDirection = "back" | "forward";

export interface NavLocation {
  section: NavSection;
  /** Web App (`section === "app"`) and its sub-tab. */
  appId?: string;
  tabId?: number;
  /** Browser tab (`section === "browser"`). */
  browserTabId?: number;
  /** Board task detail. */
  taskId?: string;
  /** Agents: the agent and its thread. */
  roleId?: string;
  threadId?: string;
  /** Settings sub-page. */
  settingsTab?: string;
}

export interface NavHistory {
  readonly entries: readonly NavLocation[];
  /** Current entry (`-1` while empty). */
  readonly index: number;
}

export const NAV_HISTORY_LIMIT = 100;
export const EMPTY_NAV_HISTORY: NavHistory = Object.freeze({ entries: Object.freeze([]) as readonly NavLocation[], index: -1 });

/** The store fields a location is read from. */
export interface NavStateView {
  section: string;
  activeAppId?: string;
  activeAppTabs?: Readonly<Record<string, number>>;
  activeBrowserTabId?: number;
  browserTabs: readonly PodBrowserTab[];
  taskId?: string;
  agentRoleId?: string;
  threadId?: string;
  settingsTab?: string;
}

/** What can still be navigated to (and named, for tooltips). */
export interface NavWorld {
  webApps: readonly { id: string; name: string }[];
  browserTabs: readonly PodBrowserTab[];
  activeAppTabs?: Readonly<Record<string, number>>;
  tasks: readonly { id: string; title: string }[];
  /** Shipped / archived tasks loaded for the Board's history columns. */
  history?: Readonly<Record<string, readonly { id: string; title: string }[] | undefined>>;
  roles: readonly { id: string; name: string }[];
  threads: readonly { id: string }[];
}

const SECTIONS = new Set<string>(["app", "browser", "board", "inbox", "agents", "macros", "clips", "memory", "settings"]);

/** Where the user is right now. */
export function locationOf(state: NavStateView): NavLocation {
  const section = (SECTIONS.has(state.section) ? state.section : "board") as NavSection;
  switch (section) {
    case "app": {
      if (!state.activeAppId) return { section };
      const tabId = currentTab(state)?.tabId;
      return { section, appId: state.activeAppId, ...(tabId !== undefined && { tabId }) };
    }
    case "browser": {
      const browserTabId = currentTab(state)?.tabId;
      return { section, ...(browserTabId !== undefined && { browserTabId }) };
    }
    case "board":
      return { section, ...(state.taskId && { taskId: state.taskId }) };
    case "agents":
      return { section, ...(state.agentRoleId && { roleId: state.agentRoleId }), ...(state.threadId && { threadId: state.threadId }) };
    case "settings":
      return { section, ...(state.settingsTab && { settingsTab: state.settingsTab }) };
    default:
      return { section };
  }
}

const KEYS = ["section", "appId", "tabId", "browserTabId", "taskId", "roleId", "threadId", "settingsTab"] as const;

export function sameLocation(a: NavLocation | undefined, b: NavLocation | undefined): boolean {
  if (!a || !b) return a === b;
  return KEYS.every((key) => a[key] === b[key]);
}

/**
 * `next` only fills in what `prev` did not know yet (the Browser before its tabs loaded, an agent before its
 * thread existed): update the entry in place instead of recording a step.
 */
function refines(prev: NavLocation, next: NavLocation): boolean {
  if (prev.section !== next.section) return false;
  if (prev.section === "app") return prev.appId === next.appId && prev.tabId === undefined;
  if (prev.section === "browser") return prev.browserTabId === undefined;
  if (prev.section === "agents") return prev.roleId === next.roleId && prev.threadId === undefined;
  return false;
}

/** Record a navigation (no-op when nothing moved; drops forward entries; keeps at most `limit`). */
export function recordNavLocation(history: NavHistory, location: NavLocation, limit = NAV_HISTORY_LIMIT): NavHistory {
  const current = history.entries[history.index];
  if (current && sameLocation(current, location)) return history;
  if (current && refines(current, location)) return replaceCurrentLocation(history, location);
  const entries = [...history.entries.slice(0, history.index + 1), location];
  const overflow = Math.max(0, entries.length - limit);
  return { entries: entries.slice(overflow), index: entries.length - 1 - overflow };
}

/** Swap the current entry for where a Back / Forward actually landed. */
export function replaceCurrentLocation(history: NavHistory, location: NavLocation): NavHistory {
  if (history.index < 0) return recordNavLocation(history, location);
  if (sameLocation(history.entries[history.index], location)) return history;
  const entries = [...history.entries];
  entries[history.index] = location;
  return { entries, index: history.index };
}

const findTask = (world: NavWorld, id: string) => world.tasks.find((task) => task.id === id)
  ?? Object.values(world.history ?? {}).flatMap((items) => items ?? []).find((task) => task.id === id);

/**
 * The location as it can be shown today: `undefined` when its target is gone (closed Browser tab,
 * deleted Web App or agent), otherwise the location — degraded to its parent when only a detail is
 * gone (a closed Web App sub-tab → the app's current tab, a deleted task → Board, a removed thread → the agent).
 */
export function resolveNavLocation(location: NavLocation, world: NavWorld): NavLocation | undefined {
  switch (location.section) {
    case "app": {
      if (!location.appId || !world.webApps.some((app) => app.id === location.appId)) return undefined;
      const appTabs = world.browserTabs.filter((tab) => tab.appId === location.appId);
      if (location.tabId !== undefined && appTabs.some((tab) => tab.tabId === location.tabId)) return location;
      const preferred = world.activeAppTabs?.[location.appId];
      const tabId = (appTabs.find((tab) => tab.tabId === preferred) ?? appTabs[0])?.tabId;
      return { section: "app", appId: location.appId, ...(tabId !== undefined && { tabId }) };
    }
    case "browser":
      if (location.browserTabId === undefined) return location;
      return world.browserTabs.some((tab) => tab.tabId === location.browserTabId && !tab.appId) ? location : undefined;
    case "board":
      return location.taskId && !findTask(world, location.taskId) ? { section: "board" } : location;
    case "agents": {
      if (location.roleId && !world.roles.some((role) => role.id === location.roleId)) return undefined;
      if (location.threadId && !world.threads.some((thread) => thread.id === location.threadId)) {
        return location.roleId ? { section: "agents", roleId: location.roleId } : undefined;
      }
      return location;
    }
    default:
      return location;
  }
}

/**
 * Step Helm's history one entry back / forward from `current` (where the user really is).
 * Gone and duplicate entries on the way are pruned; `target` is undefined when there is nowhere to go.
 */
export function stepNavHistory(history: NavHistory, direction: NavDirection, world: NavWorld, current: NavLocation): { history: NavHistory; target?: NavLocation } {
  const entries = [...history.entries];
  let index = history.index;
  const delta = direction === "back" ? -1 : 1;
  let i = index + delta;
  let pruned = false;
  while (i >= 0 && i < entries.length) {
    const resolved = resolveNavLocation(entries[i]!, world);
    if (resolved && !sameLocation(resolved, current)) {
      entries[i] = resolved;
      return { history: { entries, index: i }, target: resolved };
    }
    entries.splice(i, 1);
    pruned = true;
    if (direction === "back") {
      index--;
      i--;
    }
  }
  return { history: pruned ? { entries, index } : history };
}

/** Where Back / Forward in Helm's own history would land (read-only and allocation-light: runs on every render). */
export function peekNavHistory(history: NavHistory, direction: NavDirection, world: NavWorld, current: NavLocation): NavLocation | undefined {
  const delta = direction === "back" ? -1 : 1;
  for (let i = history.index + delta; i >= 0 && i < history.entries.length; i += delta) {
    const resolved = resolveNavLocation(history.entries[i]!, world);
    if (resolved && !sameLocation(resolved, current)) return resolved;
  }
  return undefined;
}

/** Which history a Back / Forward input steps. `auto` resolves with `resolveNavScope`. */
export type NavScope = "app" | "tab" | "auto";

/**
 * `auto` → `tab` while a Browser / Web App page is on screen (its `WebContentsView` visible, or a popped-out
 * window), otherwise `app` (Board, Inbox, Apps, Agents, Clips, Memory, Settings, the Browser start page).
 */
export function resolveNavScope(scope: NavScope, pageOnScreen: boolean): "app" | "tab" {
  return scope === "auto" ? (pageOnScreen ? "tab" : "app") : scope;
}

/** The scope a key asks for: ⌘[ / ⌘] always the app stack; ⌘← / ⌘→ and BrowserBack / BrowserForward contextual. */
export function navKeyScope(kind: NavKeyKind): NavScope {
  return kind === "bracket" ? "app" : "auto";
}

const SECTION_LABELS: Record<NavSection, string> = {
  app: "Web App", browser: "Browser", board: "Board", inbox: "Inbox", agents: "Agents", macros: "Apps", clips: "Clips", memory: "Memory", settings: "Settings",
};

const SETTINGS_LABELS: Record<string, string> = {
  general: "General", approvals: "Approvals", permissions: "Permissions", dictation: "Dictation", browser: "Browser", pods: "Pods & Mesh",
  hub: "Helm Hub", integrations: "Integrations", harnesses: "Harnesses", secrets: "Secrets", updates: "Updates",
};

/** Human name of a location for the sidebar's ‹ › tooltips (`Slack`, `Board`, `Settings → Updates`…). */
export function navLocationLabel(location: NavLocation, world: NavWorld): string {
  switch (location.section) {
    case "app":
      return world.webApps.find((app) => app.id === location.appId)?.name || SECTION_LABELS.app;
    case "browser": {
      const tab = world.browserTabs.find((item) => item.tabId === location.browserTabId);
      return tab?.title?.trim() || SECTION_LABELS.browser;
    }
    case "board": {
      const task = location.taskId ? findTask(world, location.taskId) : undefined;
      return task?.title ? `${task.title}` : SECTION_LABELS.board;
    }
    case "agents":
      return world.roles.find((role) => role.id === location.roleId)?.name || SECTION_LABELS.agents;
    case "settings": {
      const sub = location.settingsTab ? SETTINGS_LABELS[location.settingsTab] : undefined;
      return sub ? `Settings → ${sub}` : SECTION_LABELS.settings;
    }
    default:
      return SECTION_LABELS[location.section];
  }
}

/* ------------------------------------------------------------------------ */
/* Keys, mouse buttons and de-duplication (shell, main process, tab preload) */
/* ------------------------------------------------------------------------ */

export interface NavKeyInput { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey?: boolean }

/**
 * - `bracket`: ⌘[ / ⌘] (macOS), Ctrl+[ / Ctrl+] (Linux, Windows) — the app stack, everywhere, even while typing
 *   or with a page focused.
 * - `arrow`: ⌘← / ⌘→ (macOS), Alt+← / Alt+→ (Linux, Windows) — contextual (tab history on a page, else the app
 *   stack); only outside text fields (in a field ⌘← / ⌘→ move the caret to the line's start / end), so callers
 *   check the focus first.
 * - `media`: the BrowserBack / BrowserForward keys some keyboards have — contextual, like `arrow`.
 */
export type NavKeyKind = "bracket" | "arrow" | "media";

export function navHistoryKey(event: NavKeyInput, mac: boolean): { direction: NavDirection; kind: NavKeyKind } | undefined {
  const { key, metaKey, ctrlKey, altKey } = event;
  const shiftKey = !!event.shiftKey;
  if (key === "BrowserBack" || key === "BrowserForward") {
    if (metaKey || ctrlKey || altKey || shiftKey) return undefined;
    return { direction: key === "BrowserBack" ? "back" : "forward", kind: "media" };
  }
  if (shiftKey) return undefined;
  const mod = mac ? metaKey && !ctrlKey && !altKey : ctrlKey && !metaKey && !altKey;
  if (mod && (key === "[" || key === "]")) return { direction: key === "[" ? "back" : "forward", kind: "bracket" };
  const arrowMod = mac ? metaKey && !ctrlKey && !altKey : altKey && !ctrlKey && !metaKey;
  if (arrowMod && (key === "ArrowLeft" || key === "ArrowRight")) return { direction: key === "ArrowLeft" ? "back" : "forward", kind: "arrow" };
  return undefined;
}

/** `MouseEvent.button` of the mouse's thumb buttons: 3 = Back, 4 = Forward. */
export function navMouseButton(button: number): NavDirection | undefined {
  return button === 3 ? "back" : button === 4 ? "forward" : undefined;
}

/** Electron `app-command` (Windows, Linux: mouse thumb buttons, media keys). */
export function navAppCommand(command: string): NavDirection | undefined {
  return command === "browser-backward" ? "back" : command === "browser-forward" ? "forward" : undefined;
}

/**
 * Electron `swipe` (macOS three-finger swipe, "Swipe between pages"): `left` → Back, `right` → Forward,
 * like Safari / Chrome / VS Code.
 */
export function navSwipe(direction: string): NavDirection | undefined {
  return direction === "left" ? "back" : direction === "right" ? "forward" : undefined;
}

/**
 * Shortcut shown in tooltips: `app` → ⌘[ / ⌘] (Ctrl+[ / Ctrl+]) for the sidebar's ‹ ›,
 * `tab` → ⌘← / ⌘→ (Alt+← / Alt+→) for the Browser address bar's ← →.
 */
export function navShortcutLabel(direction: NavDirection, mac: boolean, scope: "app" | "tab" = "tab"): string {
  if (scope === "app") return `${mac ? "⌘" : "Ctrl+"}${direction === "back" ? "[" : "]"}`;
  if (mac) return direction === "back" ? "⌘←" : "⌘→";
  return direction === "back" ? "Alt+←" : "Alt+→";
}

/** Who asked for a Back / Forward step. */
export type NavCommandSource = "button" | "keyboard" | "mouse" | "media-key" | "app-command" | "swipe";

export const NAV_COMMAND_SOURCES: readonly NavCommandSource[] = ["button", "keyboard", "mouse", "media-key", "app-command", "swipe"];

/** One physical press can arrive twice: as a page / shell `mouseup` (or `keydown`) AND as the window's `app-command`. */
const HARDWARE = new Set<NavCommandSource>(["mouse", "media-key", "app-command"]);

export const NAV_DEDUPE_MS = 300;

/**
 * Drops the second report of one hardware press. A thumb-button click on Windows / Linux reaches Helm both as
 * `mouseup` (button 3 / 4) and as the window's `app-command`, in either order: the first is accepted, and the
 * first report of the *same direction from a different source* within `NAV_DEDUPE_MS` is paired with it and
 * dropped. Repeated presses from one source (a fast double-click on Back) all count.
 */
export class NavCommandDeduper {
  private recent: { source: NavCommandSource; direction: NavDirection; at: number; paired: boolean }[] = [];

  constructor(private readonly windowMs = NAV_DEDUPE_MS) {}

  accept(direction: NavDirection, source: NavCommandSource, now = Date.now()): boolean {
    if (!HARDWARE.has(source)) return true;
    this.recent = this.recent.filter((item) => now - item.at <= this.windowMs);
    const twin = this.recent.find((item) => !item.paired && item.direction === direction && item.source !== source);
    if (twin) {
      twin.paired = true;
      return false;
    }
    this.recent.push({ source, direction, at: now, paired: false });
    return true;
  }
}

/** A text field / editor that owns ⌘← / ⌘→ / Alt+← / Alt+→ (caret and word movement, sliders, selects). */
export function isEditableElement(element: unknown): boolean {
  if (!element || typeof element !== "object") return false;
  const el = element as {
    tagName?: string; type?: string; isContentEditable?: boolean; readOnly?: boolean;
    getAttribute?(name: string): string | null;
  };
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT" || tag === "IFRAME") return true;
  if (tag === "INPUT") return !/^(button|checkbox|radio|submit|reset|image|file|color|hidden)$/i.test(el.type ?? "");
  if (el.isContentEditable) return true;
  const role = el.getAttribute?.("role");
  return !!role && /^(textbox|searchbox|combobox|slider|spinbutton)$/i.test(role);
}

/** The deepest focused element, through open shadow roots. */
export function deepActiveElement(doc: { activeElement: unknown } | undefined): unknown {
  let active = doc?.activeElement as { shadowRoot?: { activeElement: unknown } | null } | null | undefined;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement as typeof active;
  return active ?? undefined;
}
