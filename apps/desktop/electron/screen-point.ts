/**
 * Point & Ask: point Helm at anything on screen and ask an agent about it, without leaving the app
 * you are in.
 *
 * Flow:
 * 1. A global hotkey (default `CommandOrControl+J`), the Command Palette or a tray menu calls
 *    {@link ScreenPointManager.start}: the floating composer opens at once (a non-activating panel on
 *    macOS, so the app you were in stays active) and what you were looking at is attached behind it:
 *    - a Helm window: the visible Browser / Web App tab, else Helm's own UI (visible DOM text + `capturePage`);
 *    - another app: its front window (`helm-screen-point front` on macOS), cropped from a screen capture.
 *    The composer's × drops that context. Nothing leaves this computer until a question is sent.
 * 2. "Point at screen" replaces it with something specific: a transparent, content-protected overlay
 *    covers the display. Hovering hit-tests what is under the cursor:
 *    - macOS: the on-demand `helm-screen-point` Accessibility helper (`screen-point-helper.ts`),
 *      which also reports when the topmost window is Helm's own;
 *    - Helm windows (any OS): the live DOM of the visible Browser / Web App tab (isolated world) or
 *      the shell, so in-Helm snapping works on Linux / Windows and without Accessibility.
 *    Click snaps to the highlighted element; a drag > 8px selects any rectangle instead.
 * 3. On selection the highlight stays anchored (click-through), a cropped screenshot is saved, and
 *    a floating composer opens below it (clamped to the work area). Enter hands the question to
 *    Helm's renderer (`EVENTS.pointAskSubmit`), which posts it with `threads.send` over its existing
 *    pod connection and streams the reply back (`IPC.pointAskUpdate`): no second pod connection.
 *    The composer expands into a draggable mini-chat with Copy / Open in Helm / ×.
 *
 * The helper runs only while reading the front window or pointing (stopped once that is done).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import {
  BrowserWindow, clipboard, desktopCapturer, globalShortcut, screen, shell, systemPreferences,
  type Display, type NativeImage, type WebContents,
} from "electron";
import type {
  DesktopPointAskConfigureInput, DesktopPointAskRegistration, DesktopPointAskSubmit, DesktopReservedShortcut,
} from "../src/lib/desktop-bridge";
import {
  pointAppLabel, pointContextLabel, pointIconKind, pointScreenDetail, pointSummary,
  type PointAgentOption, type PointChatMessage, type PointChatSnapshot, type PointHoverResult, type PointOverlayState,
  type PointPopoverState, type PointRect, type PointScreenshot, type PointTarget,
} from "../src/lib/point-context";
import {
  composeCardHeight, intersectRect, placePopover, POINT_CHAT_CARD, POINT_COMPOSE_CARD, POINT_POPOVER_GAP, popoverWindowSize,
  rectContains, resizePopover, toLocalRect, type PopoverPlacement,
} from "../src/lib/point-geometry";
import { formatAcceleratorLabel, isSingleModifierShortcut, shortcutsCollide } from "../src/lib/shortcut-recorder";
import { EVENTS } from "./channels";
import { diag } from "./diagnostics";
import { detectFrontmostWindow, type FrontmostWindowInfo } from "./dictation";
import { preventPanelActivation } from "./mac-panel";
import { buildDomHitScript, buildDomScreenContextScript, POINT_OVERLAY_HTML, POINT_POPOVER_HTML } from "./screen-point-html";
import { normalizeBounds, ScreenPointHelper, ScreenPointHelperError, findScreenPointBinary, type ScreenPointElementHit } from "./screen-point-helper";
import { dataDir } from "./pods";

/** Isolated JS world for DOM hit-tests inside web pages (page scripts cannot see or spoof it). */
const POINT_WORLD_ID = 1999;
const DOM_HIT_TIMEOUT_MS = 450;
/** How long Enter waits for the screen context that is still being read. */
const AUTO_CAPTURE_SEND_WAIT_MS = 1200;
const POPOVER_TITLE = "Helm Point & Ask";
/** Popover window sizes: the card plus the page's transparent shadow pad (`point-geometry.ts`). */
export const COMPOSE_SIZE = popoverWindowSize(POINT_COMPOSE_CARD);
export const CHAT_SIZE = popoverWindowSize(POINT_CHAT_CARD);
const MAX_SCREENSHOT_EDGE = 1600;
const KEEP_SCREENSHOTS = 40;
const ACCESSIBILITY_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

/* ------------------------------- pure helpers ------------------------------ */

/** The reserved Helm hotkey `shortcut` collides with, if any. */
export function pointShortcutCollision(
  shortcut: string,
  reserved: readonly DesktopReservedShortcut[] | undefined,
  isMac: boolean,
): DesktopReservedShortcut | undefined {
  if (!shortcut.trim()) return undefined;
  return (reserved ?? []).find((entry) => entry?.shortcut?.trim() && shortcutsCollide(shortcut, entry.shortcut, isMac));
}

/** `window:1234:0` (macOS `getMediaSourceId`) → 1234 (the CGWindowID). */
export function parseMediaSourceWindowId(id: string | undefined): number | undefined {
  const match = /^window:(\d+):/.exec(id ?? "");
  return match ? Number(match[1]) : undefined;
}

/** A Helm surface the DOM hit-test ran on (screen rect in DIP). */
export interface PointSurfaceInfo {
  kind: "tab" | "shell";
  rect: PointRect;
  tabId?: number;
  appId?: string;
  appName?: string;
  title?: string;
  url?: string;
}

const text = (value: unknown, max = 600): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
};

function hostOf(url: string | undefined): string | undefined {
  try { return url ? new URL(url).hostname.replace(/^www\./, "") || undefined : undefined; } catch { return undefined; }
}

/** Links from the mini-chat open in the default browser only when they are plain web / mail URLs. */
export function safeExternalUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2000) return undefined;
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** DOM hit-test result (viewport CSS px) → screen-space target, clipped to the surface. */
export function targetFromDomHit(raw: unknown, surface: PointSurfaceInfo, zoom = 1): PointTarget | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const rect = normalizeBounds(value.rect);
  if (!rect) return undefined;
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const bounds = intersectRect(
    { x: surface.rect.x + rect.x * z, y: surface.rect.y + rect.y * z, width: rect.width * z, height: rect.height * z },
    surface.rect,
  );
  if (bounds.width < 2 || bounds.height < 2) return undefined;
  const shellUi = surface.kind === "shell";
  const url = shellUi ? undefined : text(value.url, 2000) ?? surface.url;
  const docTitle = text(value.docTitle, 300);
  return {
    kind: "element",
    source: shellUi ? "helm-shell" : "helm-tab",
    bounds,
    appName: shellUi ? "Helm" : surface.appName ?? hostOf(url) ?? docTitle ?? "Helm Browser",
    ...((docTitle ?? surface.title) && { windowTitle: docTitle ?? surface.title }),
    ...(text(value.role, 60) && { role: text(value.role, 60) }),
    ...(text(value.title) && { title: text(value.title) }),
    ...(text(value.snippet, 120) && { snippet: text(value.snippet, 120) }),
    ...(text(value.contextText, 6000) && { contextText: text(value.contextText, 6000) }),
    ...(!shellUi && surface.tabId !== undefined && { tabId: surface.tabId }),
    ...(!shellUi && surface.appId && { appId: surface.appId }),
    ...(url && { url }),
  };
}

/** {@link buildDomScreenContextScript} result → the whole surface as a target (the page may not have answered). */
export function targetFromDomScreen(raw: unknown, surface: PointSurfaceInfo): PointTarget {
  const value = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const shellUi = surface.kind === "shell";
  const url = shellUi ? undefined : text(value.url, 2000) ?? surface.url;
  const title = shellUi ? text(value.heading, 80) : text(value.title, 300) ?? text(surface.title, 300);
  const snippet = text(value.selection, 120)?.replace(/\s+/g, " ");
  const contextText = text(value.contextText, 6000);
  return {
    kind: "screen",
    source: shellUi ? "helm-shell" : "helm-tab",
    bounds: surface.rect,
    appName: shellUi ? "Helm" : surface.appName ?? hostOf(url) ?? "Helm Browser",
    ...(title && { windowTitle: title }),
    ...(snippet && { snippet }),
    ...(contextText && { contextText }),
    ...(!shellUi && surface.tabId !== undefined && { tabId: surface.tabId }),
    ...(!shellUi && surface.appId && { appId: surface.appId }),
    ...(url && { url }),
  };
}

/** The front window of another app → a screen target; `display` stands in when its bounds are unknown. */
export function targetFromFrontWindow(front: Partial<ScreenPointElementHit>, display: PointRect): PointTarget {
  return {
    kind: "screen",
    source: "os",
    bounds: front.bounds ?? display,
    ...(front.appName && { appName: front.appName }),
    ...(front.bundleId && { bundleId: front.bundleId }),
    ...(front.pid !== undefined && { pid: front.pid }),
    ...(front.windowTitle && { windowTitle: front.windowTitle }),
    ...(front.snippet && { snippet: front.snippet }),
    ...(front.contextText && { contextText: front.contextText }),
    ...(front.url && { url: front.url }),
  };
}

/** Accessibility hit → target; undefined without usable bounds. */
export function targetFromOsHit(hit: ScreenPointElementHit): PointTarget | undefined {
  if (!hit.bounds) return undefined;
  return {
    kind: "element",
    source: "os",
    bounds: hit.bounds,
    ...(hit.appName && { appName: hit.appName }),
    ...(hit.bundleId && { bundleId: hit.bundleId }),
    ...(hit.pid !== undefined && { pid: hit.pid }),
    ...(hit.windowTitle && { windowTitle: hit.windowTitle }),
    role: hit.role,
    ...(hit.title && { title: hit.title }),
    ...(hit.description && { description: hit.description }),
    ...(hit.value && { value: hit.value }),
    ...(hit.snippet && { snippet: hit.snippet }),
    ...(hit.contextText && { contextText: hit.contextText }),
  };
}

/** Keep only well-formed chat fields from the renderer (bounded sizes). */
export function sanitizeChatSnapshot(raw: unknown, sessionId: string): PointChatSnapshot | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const phases = ["sending", "working", "waiting", "done", "error"] as const;
  const phase = phases.find((item) => item === value.phase) ?? "working";
  const messages = Array.isArray(value.messages) ? value.messages.slice(-40).flatMap((item): PointChatMessage[] => {
    if (!item || typeof item !== "object") return [];
    const m = item as Record<string, unknown>;
    if ((m.role !== "owner" && m.role !== "agent") || typeof m.text !== "string") return [];
    return [{ id: String(m.id ?? ""), role: m.role, text: m.text.slice(0, 40_000), ...(m.streaming === true && { streaming: true }) }];
  }) : [];
  return {
    sessionId,
    phase,
    messages,
    ...(text(value.threadId, 80) && { threadId: text(value.threadId, 80) }),
    ...(text(value.agentName, 80) && { agentName: text(value.agentName, 80) }),
    ...(text(value.status, 160) && { status: text(value.status, 160) }),
    ...(text(value.error, 400) && { error: text(value.error, 400) }),
  };
}

/* --------------------------------- manager -------------------------------- */

interface Surface extends PointSurfaceInfo {
  window: BrowserWindow;
  contents: WebContents;
}

interface Resolved {
  target?: PointTarget;
  surface?: Surface;
  hint?: PointHoverResult["hint"];
}

interface Selection { target: PointTarget; surface?: Surface; screenshot?: PointScreenshot }

/** One background read of the screen the composer opened over. */
interface AutoCapture {
  /** Settles when the read ends or is given up; never rejects. */
  done: Promise<void>;
  settle(): void;
}

interface PointSession {
  id: string;
  display: Display;
  overlay?: BrowserWindow;
  popover?: BrowserWindow;
  /** Helm window that had focus when pointing started (refocused on cancel). */
  helmWindowAtStart?: BrowserWindow;
  hits: Map<number, { target: PointTarget; surface?: Surface }>;
  nextToken: number;
  selected?: Selection;
  /** The screen is still being read. Cleared by pointing, × and sending, after which late results are dropped. */
  autoCapture?: AutoCapture;
  /** The screen context attached before "Point at screen", put back when pointing is cancelled. */
  beforePoint?: Selection;
  /** A question went out (its screenshot must outlive the session). */
  sent?: boolean;
  submitting?: boolean;
  popoverState?: PointPopoverState;
  placement?: PopoverPlacement;
  threadId?: string;
  agentRoleId?: string;
  insertId: number;
  shownAt: number;
}

interface WindowEntry { loaded: boolean; state?: unknown }

export interface ScreenPointManagerOptions {
  mainWindow: () => BrowserWindow | undefined;
  /** Focus and return the popped-out Chat (`section:agents`) window when popped out. */
  focusAgentsWindow?: () => BrowserWindow | undefined;
  /** Ardia is the interface: show the chat there. False when it is not. */
  showThread?: (threadId: string) => boolean;
  /** Visible Helm tab views (`BrowserManager.pointSurfaces`). */
  surfaces?: () => Array<{
    window: BrowserWindow; contents: WebContents; viewBounds: PointRect;
    tabId: number; appId?: string; appName?: string; title: string; url: string;
  }>;
  /** Popped-out Helm section windows: like the main window, their own page is Helm UI. */
  isShellWindow?: (win: BrowserWindow) => boolean;
  /** Frontmost app + window title when the macOS helper cannot tell (tests replace it). */
  frontmostWindow?: (platform: NodeJS.Platform) => Promise<FrontmostWindowInfo>;
  /** `dist-electron/screen-point-preload.cjs`. */
  preloadPath: string;
  appRoot?: string;
  platform?: NodeJS.Platform;
  helper?: ScreenPointHelper;
  screenshotDir?: string;
}

interface ManagerConfig {
  agents: PointAgentOption[];
  agentRoleId?: string;
  dictationAvailable: boolean;
  theme: "dark" | "light";
}

export class ScreenPointManager {
  private readonly platform: NodeJS.Platform;
  private readonly helper: ScreenPointHelper;
  private readonly screenshotDir: string;
  private readonly windows = new WeakMap<BrowserWindow, WindowEntry>();
  private accelerator?: string;
  private registrationKey?: string;
  private lastRegistration?: DesktopPointAskRegistration;
  private escapeRegistered = false;
  private session?: PointSession;
  private sessionCounter = 0;
  private disposed = false;
  private config: ManagerConfig = { agents: [], dictationAvailable: false, theme: "dark" };

  constructor(private readonly opts: ScreenPointManagerOptions) {
    this.platform = opts.platform ?? process.platform;
    this.helper = opts.helper ?? new ScreenPointHelper({
      findBinary: () => findScreenPointBinary(opts.appRoot),
      onLog: (message, fields) => diag.warn("app", `point & ask: ${message}`, fields),
    });
    this.screenshotDir = opts.screenshotDir ?? join(dataDir() ?? join(homedir(), ".helm"), "point", "screenshots");
  }

  /** The hotkey as last asked for. */
  get shortcut(): string | undefined { return this.lastRegistration?.shortcut; }

  private get isMac(): boolean {
    return this.platform === "darwin";
  }

  /* ------------------------------ hotkey -------------------------------- */

  /** (Re)register the global hotkey and remember agents / theme for the composer. */
  configure(input: DesktopPointAskConfigureInput): DesktopPointAskRegistration {
    const agents = Array.isArray(input?.agents)
      ? input.agents.filter((a) => a && typeof a.id === "string" && typeof a.name === "string").slice(0, 50).map((a) => ({ id: a.id, name: a.name.slice(0, 80) }))
      : this.config.agents;
    this.config = {
      agents,
      ...(typeof input?.agentRoleId === "string" && input.agentRoleId && { agentRoleId: input.agentRoleId }),
      dictationAvailable: input?.dictationAvailable === true,
      theme: input?.theme === "light" ? "light" : "dark",
    };
    if (this.session?.popoverState) {
      Object.assign(this.session.popoverState, { agents, theme: this.config.theme, dictationAvailable: this.config.dictationAvailable });
      this.pushPopover(this.session);
    }

    const accel = typeof input?.shortcut === "string" ? input.shortcut.trim() : "";
    const enabled = input?.enabled === true && !this.disposed;
    const reserved = Array.isArray(input?.reserved) ? input.reserved.filter((r) => r && typeof r.shortcut === "string") : [];
    const key = JSON.stringify([enabled, accel, reserved.map((r) => [r.label, r.shortcut])]);
    if (key === this.registrationKey && this.lastRegistration) return this.lastRegistration;
    this.registrationKey = key;
    this.unregisterHotkey();

    const result = this.registerHotkey(enabled, accel, reserved);
    this.lastRegistration = result;
    diag[result.ok ? "info" : "warn"]("app", "point & ask hotkey configured", {
      shortcut: accel, enabled, registered: result.registered, ...(result.errorCode && { errorCode: result.errorCode }),
    });
    return result;
  }

  private registerHotkey(enabled: boolean, accel: string, reserved: DesktopReservedShortcut[]): DesktopPointAskRegistration {
    if (!enabled || !accel) return { ok: true, registered: false, shortcut: accel };
    const label = formatAcceleratorLabel(accel, this.isMac);
    if (isSingleModifierShortcut(accel)) {
      return { ok: false, registered: false, shortcut: accel, errorCode: "unsupported", error: `Point & Ask needs a key combination (like ${formatAcceleratorLabel("Alt+Shift+Space", this.isMac)}), not ${label} on its own.` };
    }
    const clash = pointShortcutCollision(accel, reserved, this.isMac);
    if (clash) {
      return { ok: false, registered: false, shortcut: accel, errorCode: "conflict", error: `${label} is already your ${clash.label} hotkey. Pick a different key for Point & Ask.` };
    }
    try {
      const ok = globalShortcut.register(accel, () => { void this.start(); });
      if (!ok) return { ok: false, registered: false, shortcut: accel, errorCode: "taken", error: `${label} is already claimed by another app.` };
      this.accelerator = accel;
      return { ok: true, registered: true, shortcut: accel };
    } catch (error) {
      return { ok: false, registered: false, shortcut: accel, errorCode: "invalid", error: error instanceof Error ? error.message : String(error) };
    }
  }

  private unregisterHotkey(): void {
    if (!this.accelerator) return;
    try { globalShortcut.unregister(this.accelerator); } catch { /* ignore */ }
    this.accelerator = undefined;
  }

  private setEscape(active: boolean): void {
    if (active === this.escapeRegistered) return;
    if (active) {
      try { this.escapeRegistered = globalShortcut.register("Escape", () => this.cancelPoint()); } catch { this.escapeRegistered = false; }
    } else {
      try { globalShortcut.unregister("Escape"); } catch { /* ignore */ }
      this.escapeRegistered = false;
    }
  }

  /* ------------------------------ session ------------------------------- */

  /**
   * Open Ask at once; what was on screen is read and attached behind it ({@link beginAutoCapture}). `readScreen: false`
   * opens it empty: used when a web page asked, because only the person may have their screen read.
   */
  async start(opts: { readScreen?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
    if (this.disposed) return { ok: false, error: "Point & Ask is shutting down." };
    const existing = this.session;
    if (existing?.overlay && !existing.overlay.isDestroyed() && !existing.selected) {
      existing.overlay.focus();
      return { ok: true };
    }
    if (existing?.popover && !existing.popover.isDestroyed()) {
      existing.popover.focus();
      return { ok: true };
    }
    this.closeSession("restart");
    let display: Display;
    try {
      display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const focused = BrowserWindow.getFocusedWindow();
    const session: PointSession = {
      id: `pt_${Date.now().toString(36)}_${(++this.sessionCounter).toString(36)}`,
      display,
      ...(focused && !focused.isDestroyed() && { helmWindowAtStart: focused }),
      hits: new Map(),
      nextToken: 1,
      insertId: 0,
      shownAt: Date.now(),
    };
    this.session = session;
    const area = display.workArea;
    session.popoverState = {
      phase: "compose", theme: this.config.theme, isMac: this.isMac,
      kind: "plain", appLabel: "Ask Helm", summary: "", snippet: "",
      agents: this.config.agents, agentRoleId: this.config.agentRoleId,
      dictationAvailable: this.config.dictationAvailable, capturing: opts.readScreen !== false,
    };
    session.popover = this.createPointWindow(session, {
      ...COMPOSE_SIZE, x: Math.round(area.x + (area.width - COMPOSE_SIZE.width) / 2),
      y: Math.round(area.y + (area.height - COMPOSE_SIZE.height) / 3),
    }, "popover");
    this.pushPopover(session);
    if (opts.readScreen !== false) this.beginAutoCapture(session);
    return { ok: true };
  }

  private point(session: PointSession) {
    if (session.overlay || session.submitting || session.popoverState?.phase !== "compose") return { ok: false };
    const { display } = session;
    this.endAutoCapture(session);
    // Whatever gets picked replaces the screen context; cancelling brings it back.
    session.beforePoint = session.selected;
    session.selected = undefined;
    // The composer vanishes at once, but on macOS it stays ordered in (invisible, click-through) until the
    // overlay is up: dropping the only visible panel first leaves nothing of Helm's in front, and the next
    // window shown could activate Helm. `parkPopover` hides it for real once the overlay shows.
    if (this.isMac) this.fadePopover(session);
    else session.popover?.hide();
    session.overlay = this.createPointWindow(session, display.bounds, "overlay");
    this.setState(session.overlay, { mode: "pointing", theme: this.config.theme, isMac: this.isMac } satisfies PointOverlayState);
    this.setEscape(true);
    // Warm the helper (spawn + permission probe) while the overlay paints.
    if (this.isMac && this.helper.available) void this.helper.permission().catch(() => {});
    diag.info("app", "point & ask started", { display: display.id, helmFocused: Boolean(session.helmWindowAtStart), helper: this.isMac && this.helper.available });
    return { ok: true };
  }

  private createPointWindow(session: PointSession, bounds: PointRect, kind: "overlay" | "popover"): BrowserWindow {
    const win = new BrowserWindow({
      x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height),
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      resizable: false,
      movable: kind === "popover",
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      enableLargerThanScreen: kind === "overlay",
      // A non-activating panel: takes keys and clicks without activating Helm (the app you were in stays frontmost).
      ...(this.isMac && { type: "panel" as const }),
      webPreferences: {
        preload: this.opts.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: kind === "popover",
      },
    });
    this.windows.set(win, { loaded: false });
    // Before the first show: clicking an Electron 45 panel activates Helm on macOS 26+ unless the window
    // prevents activation natively (`mac-panel.ts`, electron/electron#53889).
    if (this.isMac) preventPanelActivation(win, { appRoot: this.opts.appRoot, platform: this.platform });
    // Never show up in screenshots / screen shares (incl. our own cropped capture).
    try { win.setContentProtection(true); } catch { /* unsupported platform */ }
    try { win.setAlwaysOnTop(true, "screen-saver"); } catch { /* ignore */ }
    if (this.isMac) {
      // skipTransformProcessType keeps Helm a regular Dock app (see the Dictation HUD).
      try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch { /* ignore */ }
    }
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.webContents.once("did-finish-load", () => {
      const entry = this.windows.get(win);
      if (!entry || win.isDestroyed()) return;
      entry.loaded = true;
      if (entry.state !== undefined) win.webContents.send(EVENTS.screenPointState, entry.state);
      if (kind === "overlay") win.setBounds({ x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) });
      win.show();
      win.focus();
      session.shownAt = Date.now();
      if (kind === "overlay" && session.overlay === win && !session.selected) this.parkPopover(session);
    });
    win.on("blur", () => {
      // macOS: pointing ends when another app activates (⌘Tab, Mission Control, …). Elsewhere window
      // managers send stray blurs around always-on-top windows, so only Esc / right-click cancel there
      // (Esc is a global shortcut while pointing, so the overlay can never trap you).
      if (!this.isMac || kind !== "overlay" || this.session !== session || session.selected || Date.now() - session.shownAt < 500) return;
      this.cancelPoint();
    });
    win.on("closed", () => {
      if (this.session !== session) return;
      if (kind === "popover") this.closeSession("popover-closed");
      else if (!session.selected && session.overlay === win) this.cancelPoint();
    });
    const html = kind === "overlay" ? POINT_OVERLAY_HTML : POINT_POPOVER_HTML;
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
    return win;
  }

  private setState(win: BrowserWindow | undefined, state: unknown): void {
    if (!win || win.isDestroyed()) return;
    const entry = this.windows.get(win) ?? { loaded: false };
    entry.state = state;
    this.windows.set(win, entry);
    if (entry.loaded && !win.webContents.isDestroyed()) win.webContents.send(EVENTS.screenPointState, state);
  }

  private pushPopover(session: PointSession): void {
    if (session.popoverState) this.setState(session.popover, { ...session.popoverState, agents: [...session.popoverState.agents] });
  }

  /** Pointing starts: make the composer invisible and click-through without ordering it out yet. */
  private fadePopover(session: PointSession): void {
    const popover = session.popover;
    if (!popover || popover.isDestroyed()) return;
    try { popover.setOpacity(0); } catch { /* ignore */ }
    try { popover.setIgnoreMouseEvents(true); } catch { /* ignore */ }
  }

  /** The overlay is up: order the (already invisible) composer out. */
  private parkPopover(session: PointSession): void {
    const popover = session.popover;
    if (popover && !popover.isDestroyed() && popover.isVisible()) popover.hide();
  }

  /** Bring the composer back (opaque, clickable, key) after pointing is cancelled or something is picked. */
  private revealPopover(session: PointSession): void {
    const popover = session.popover;
    if (!popover || popover.isDestroyed()) return;
    try { popover.setOpacity(1); } catch { /* ignore */ }
    try { popover.setIgnoreMouseEvents(false); } catch { /* ignore */ }
    popover.show();
    popover.focus();
  }

  private cancelPoint(): void {
    const session = this.session;
    if (!session?.overlay || session.selected) return;
    const overlay = session.overlay;
    session.overlay = undefined;
    this.setEscape(false);
    this.helper.stop();
    session.selected = session.beforePoint;
    session.beforePoint = undefined;
    this.pushPopover(session);
    if (!overlay.isDestroyed()) overlay.destroy();
    this.revealPopover(session);
  }

  /** Close the overlay + popover, stop the helper and (on cancel) refocus the Helm window you were in. */
  closeSession(reason: string): void {
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    this.endAutoCapture(session);
    this.setEscape(false);
    this.helper.stop();
    if (!session.sent) for (const item of [session.selected, session.beforePoint]) this.discardScreenshot(item?.screenshot);
    for (const win of [session.overlay, session.popover]) {
      if (win && !win.isDestroyed()) {
        try { win.destroy(); } catch { /* ignore */ }
      }
    }
    const main = this.opts.mainWindow();
    if (main && !main.isDestroyed() && session.popover) main.webContents.send(EVENTS.pointAskClosed, { sessionId: session.id });
    const helmWin = session.helmWindowAtStart;
    if (reason !== "opened" && reason !== "restart" && helmWin && !helmWin.isDestroyed() && helmWin.isVisible()) {
      try { helmWin.focus(); } catch { /* ignore */ }
    }
    diag.info("app", "point & ask closed", { reason, sent: Boolean(session.threadId) });
  }

  /* --------------------------- overlay / popover IPC ---------------------- */

  /** One operation from the overlay or popover page (only its own windows may call). */
  async handleInvoke(sender: WebContents, raw: unknown): Promise<unknown> {
    const session = this.session;
    if (!session || !raw || typeof raw !== "object") return undefined;
    const fromOverlay = Boolean(session.overlay && !session.overlay.isDestroyed() && sender === session.overlay.webContents);
    const fromPopover = Boolean(session.popover && !session.popover.isDestroyed() && sender === session.popover.webContents);
    if (!fromOverlay && !fromPopover) return undefined;
    const payload = raw as Record<string, unknown>;
    switch (payload.op) {
      case "point": return fromPopover ? this.point(session) : undefined;
      case "clear-context": return fromPopover ? this.clearContext(session) : undefined;
      case "hit":
        return fromOverlay && !session.selected ? this.hover(session, Number(payload.x), Number(payload.y)) : {};
      case "select":
        return fromOverlay ? this.selectToken(session, Number(payload.token)) : undefined;
      case "select-region":
        return fromOverlay ? this.selectRegion(session, payload.rect) : undefined;
      case "cancel":
      case "close":
        if (fromOverlay && !session.selected) {
          this.cancelPoint();
          return { ok: true };
        }
        this.closeSession(payload.op === "cancel" ? "cancelled" : "closed");
        return { ok: true };
      case "open-accessibility":
        await this.openAccessibilitySettings();
        return { ok: true };
      case "send":
        return fromPopover ? this.send(session, payload.text, payload.agentRoleId) : undefined;
      case "fit":
        return fromPopover ? this.fitPopover(session, payload.height) : undefined;
      case "open-link": {
        const url = fromPopover ? safeExternalUrl(payload.url) : undefined;
        if (url) await shell.openExternal(url).catch(() => {});
        return { ok: Boolean(url) };
      }
      case "copy":
        if (fromPopover && typeof payload.text === "string") clipboard.writeText(payload.text.slice(0, 200_000));
        return { ok: true };
      case "open-thread":
        return fromPopover ? this.openThread(session) : undefined;
      case "dictate": {
        const main = this.opts.mainWindow();
        if (fromPopover && main && !main.isDestroyed()) main.webContents.send(EVENTS.pointAskDictate, { sessionId: session.id });
        return { ok: true };
      }
      default:
        return undefined;
    }
  }

  /** Renderer → popover: live chat state or dictated text. */
  handleUpdate(raw: unknown): void {
    const session = this.session;
    if (!session?.popoverState || !raw || typeof raw !== "object") return;
    const input = raw as { sessionId?: unknown; chat?: unknown; insertText?: unknown };
    if (input.sessionId !== session.id) return;
    if (input.chat !== undefined) {
      const chat = sanitizeChatSnapshot(input.chat, session.id);
      if (chat) {
        if (chat.threadId) session.threadId = chat.threadId;
        session.popoverState.chat = chat;
      }
    }
    if (typeof input.insertText === "string" && input.insertText.trim()) {
      session.popoverState.insert = { id: ++session.insertId, text: input.insertText.trim().slice(0, 8000) };
    }
    this.pushPopover(session);
    // With Ardia as the interface the chat goes on there, once the question is in it.
    if (session.threadId && session.popoverState.chat && !["sending", "error"].includes(session.popoverState.chat.phase) && this.opts.showThread?.(session.threadId)) this.closeSession("opened");
  }

  private async hover(session: PointSession, x: number, y: number): Promise<PointHoverResult> {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return {};
    const origin = { x: session.display.bounds.x, y: session.display.bounds.y };
    const found = await this.resolveAt(session, { x: origin.x + x, y: origin.y + y });
    if (this.session !== session || session.selected) return {};
    if (!found.target) return found.hint ? { hint: found.hint } : {};
    const token = session.nextToken++;
    session.hits.set(token, { target: found.target, ...(found.surface && { surface: found.surface }) });
    for (const key of session.hits.keys()) {
      if (session.hits.size <= 24) break;
      session.hits.delete(key);
    }
    const visible = intersectRect(found.target.bounds, session.display.bounds);
    const snippet = (found.target.snippet || found.target.title || "").replace(/\s+/g, " ").trim();
    return {
      token,
      local: toLocalRect(visible, origin),
      appLabel: pointAppLabel(found.target),
      icon: pointIconKind(found.target),
      ...(snippet && { snippet: snippet.length > 60 ? `${snippet.slice(0, 59)}…` : snippet }),
      ...(found.hint && { hint: found.hint }),
    };
  }

  /** What is under a global point: Helm DOM, an OS element, or nothing (+ a hint). */
  private async resolveAt(session: PointSession, point: { x: number; y: number }): Promise<Resolved> {
    if (this.isMac && this.helper.available) {
      try {
        const hit = await this.helper.hit(point.x, point.y, { helmPid: process.pid, ignoreWindowIds: this.ownWindowIds(session) });
        if (!hit) return {};
        if (hit.helm) return (await this.helmHit(this.windowById(hit.windowId), point)) ?? {};
        const target = targetFromOsHit(hit);
        return target ? { target } : {};
      } catch (error) {
        if (error instanceof ScreenPointHelperError && error.code === "not_trusted") return { hint: "accessibility" };
        // Missing / crashed / slow helper: fall back to Helm-only snapping below.
      }
    }
    // Without the Accessibility helper the window stacking order is unknown: only snap inside the
    // Helm window that was focused when pointing started; anywhere else is drag-to-select.
    const inHelm = await this.helmHit(session.helmWindowAtStart, point);
    if (inHelm) return inHelm;
    return { hint: this.isMac && this.helper.available ? undefined : "region-only" };
  }

  private ownWindowIds(session: PointSession): number[] {
    const ids: number[] = [];
    for (const win of [session.overlay, session.popover]) {
      if (!win || win.isDestroyed()) continue;
      const id = parseMediaSourceWindowId(safe(() => win.getMediaSourceId()));
      if (id !== undefined) ids.push(id);
    }
    return ids;
  }

  private windowById(windowId: number | undefined): BrowserWindow | undefined {
    if (windowId === undefined) return this.opts.mainWindow();
    return BrowserWindow.getAllWindows().find((win) => !win.isDestroyed() && parseMediaSourceWindowId(safe(() => win.getMediaSourceId())) === windowId);
  }

  /* ----------------------------- screen context --------------------------- */

  /** Read what the owner was looking at, without holding up the composer. */
  private beginAutoCapture(session: PointSession): void {
    let settle = () => {};
    const done = new Promise<void>((resolve) => { settle = resolve; });
    const run: AutoCapture = { done, settle };
    session.autoCapture = run;
    const started = Date.now();
    void this.autoCaptureContext(session, run).catch((error) => {
      diag.warn("app", "ask helm screen context failed", { error: error instanceof Error ? error.message : String(error) });
    }).then(() => {
      if (session.autoCapture !== run) return;
      this.endAutoCapture(session);
      this.pushPopover(session);
      const target = session.selected?.target;
      diag.info("app", "ask helm screen context", {
        ms: Date.now() - started, source: target?.source, contextChars: target?.contextText?.length ?? 0, screenshot: Boolean(session.selected?.screenshot),
      });
    });
  }

  /** Stop waiting for the screen: whatever it still finds is dropped. */
  private endAutoCapture(session: PointSession): void {
    const run = session.autoCapture;
    session.autoCapture = undefined;
    if (session.popoverState) delete session.popoverState.capturing;
    run?.settle();
  }

  private async autoCaptureContext(session: PointSession, run: AutoCapture): Promise<void> {
    const live = () => this.session === session && session.autoCapture === run;
    const attach = (target: PointTarget, surface?: Surface, screenshot?: PointScreenshot) => {
      if (!live()) {
        this.discardScreenshot(screenshot);
        return;
      }
      this.attachScreen(session, { target, ...(surface && { surface }), ...(screenshot && { screenshot }) });
    };
    const readSurface = async (surface: Surface) => {
      const shot = this.capture(session, surface.rect, { surface, quiet: true }).catch(() => undefined);
      const target = targetFromDomScreen(await this.readScreenText(surface), surface);
      attach(target, surface);
      const screenshot = await shot;
      if (screenshot) attach(target, surface, screenshot);
    };

    const focused = this.screenSurface(session.helmWindowAtStart);
    if (focused) return readSurface(focused);

    const front = await this.frontWindow(session, live);
    if (!live()) return;
    if (front.helm) {
      const surface = this.screenSurface(front.window) ?? this.screenSurface(this.opts.mainWindow());
      return surface ? readSurface(surface) : undefined;
    }
    // The front window may be on another display than the cursor.
    const display = (front.hit.bounds && safe(() => screen.getDisplayMatching(roundRect(front.hit.bounds!)))) || session.display;
    const target = targetFromFrontWindow(front.hit, display.bounds);
    const named = Boolean(target.appName || target.windowTitle || target.contextText);
    if (named) attach(target);
    const screenshot = await this.capture(session, intersectRect(target.bounds, display.bounds), { display, quiet: true });
    if (screenshot) attach(target, undefined, screenshot);
  }

  /** The visible page of a Helm window: its Browser / Web App tab, else Helm's own UI. */
  private screenSurface(win: BrowserWindow | undefined): Surface | undefined {
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return undefined;
    const surfaces = this.surfacesFor(win);
    if (!surfaces.some((item) => item.kind === "shell") && this.opts.isShellWindow?.(win)) {
      surfaces.push({ kind: "shell", window: win, contents: win.webContents, rect: win.getContentBounds(), appName: "Helm" });
    }
    const usable = surfaces.filter((item) => !item.contents.isDestroyed() && item.rect.width >= 2 && item.rect.height >= 2);
    return usable.find((item) => item.kind === "tab") ?? usable[0];
  }

  private async readScreenText(surface: Surface): Promise<unknown> {
    return this.runInSurface(surface, buildDomScreenContextScript());
  }

  /** Run a read-only script in a Helm surface: isolated from the page's own scripts in tabs. Null when it fails or stalls. */
  private async runInSurface(surface: Surface, code: string): Promise<unknown> {
    try {
      const run = surface.kind === "tab"
        ? surface.contents.executeJavaScriptInIsolatedWorld(POINT_WORLD_ID, [{ code }])
        : surface.contents.executeJavaScript(code);
      return await withTimeout(Promise.resolve(run), DOM_HIT_TIMEOUT_MS);
    } catch {
      return null;
    }
  }

  /** The front window when no Helm window had focus. Every field is best-effort. */
  private async frontWindow(session: PointSession, live: () => boolean): Promise<{ helm: true; window?: BrowserWindow } | { helm?: false; hit: Partial<ScreenPointElementHit> }> {
    if (this.isMac && this.helper.available) {
      const own = { helmPid: process.pid, ignoreWindowIds: this.ownWindowIds(session) };
      try {
        const hit = await this.helper.front(own);
        if (hit?.helm) return { helm: true, window: this.windowById(hit.windowId) };
        return { hit: hit ?? {} };
      } catch (error) {
        // A helper from an older build: what is under the cursor is the closest it can tell.
        if (live() && error instanceof ScreenPointHelperError && error.code === "bad_cmd" && await this.helper.permission().catch(() => false) && live()) {
          const cursor = screen.getCursorScreenPoint();
          const hit = await this.helper.hit(cursor.x, cursor.y, own).catch(() => null);
          if (hit && !hit.helm) return { hit: { appName: hit.appName, bundleId: hit.bundleId, pid: hit.pid, windowTitle: hit.windowTitle, contextText: hit.contextText, role: "AXWindow" } };
        }
      } finally {
        // Zero idle cost while you type. Once this read is given up the helper may be serving the pointer.
        if (live()) this.helper.stop();
      }
      if (!live()) return { hit: {} };
    }
    const info = await (this.opts.frontmostWindow ?? detectFrontmostWindow)(this.platform).catch((): FrontmostWindowInfo => ({}));
    // Where focus follows the composer, it can already be the active window itself.
    return { hit: info.windowTitle === POPOVER_TITLE ? {} : { ...info } };
  }

  /** Whether a screen capture can run without asking the owner anything (Wayland opens a picker every time). */
  private canCaptureScreenQuietly(): boolean {
    return this.platform !== "linux" || !(process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === "wayland");
  }

  /** Show automatically captured context in the composer. */
  private attachScreen(session: PointSession, selection: Selection): void {
    const { target, screenshot } = selection;
    session.selected = selection;
    if (!session.popoverState) return;
    Object.assign(session.popoverState, {
      kind: target.kind,
      appLabel: pointContextLabel(target),
      summary: pointSummary(target),
      snippet: pointScreenDetail(target, 90),
      icon: pointIconKind(target),
      clearable: true,
      ...(screenshot?.thumbDataUrl && { thumb: screenshot.thumbDataUrl }),
    } satisfies Partial<PointPopoverState>);
    this.pushPopover(session);
  }

  /** ×: ask without the screen context that was attached automatically. */
  private clearContext(session: PointSession): { ok: boolean } {
    const state = session.popoverState;
    if (!state || state.phase !== "compose" || session.overlay) return { ok: false };
    this.endAutoCapture(session);
    this.discardScreenshot(session.selected?.screenshot);
    session.selected = undefined;
    Object.assign(state, { kind: "plain", appLabel: "Ask Helm", summary: "", snippet: "" } satisfies Partial<PointPopoverState>);
    delete state.thumb;
    delete state.icon;
    delete state.clearable;
    this.pushPopover(session);
    return { ok: true };
  }

  /** Delete a screenshot that was never sent. */
  private discardScreenshot(screenshot: PointScreenshot | undefined): void {
    if (screenshot) safe(() => rmSync(screenshot.path, { force: true }));
  }

  private surfacesFor(win: BrowserWindow): Surface[] {
    const content = win.getContentBounds();
    const tabs: Surface[] = (this.opts.surfaces?.() ?? []).filter((item) => item.window === win).map((item) => ({
      kind: "tab",
      window: win,
      contents: item.contents,
      rect: { x: content.x + item.viewBounds.x, y: content.y + item.viewBounds.y, width: item.viewBounds.width, height: item.viewBounds.height },
      tabId: item.tabId,
      ...(item.appId && { appId: item.appId }),
      ...(item.appName && { appName: item.appName }),
      title: item.title,
      url: item.url,
    }));
    const main = this.opts.mainWindow();
    const shellSurface: Surface[] = win === main ? [{ kind: "shell", window: win, contents: win.webContents, rect: content, appName: "Helm" }] : [];
    return [...tabs, ...shellSurface];
  }

  private async helmHit(win: BrowserWindow | undefined, point: { x: number; y: number }): Promise<Resolved | undefined> {
    if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return undefined;
    const surface = this.surfacesFor(win).find((item) => rectContains(item.rect, point));
    if (!surface || surface.contents.isDestroyed()) return undefined;
    const zoom = safe(() => surface.contents.getZoomFactor()) ?? 1;
    const code = buildDomHitScript((point.x - surface.rect.x) / zoom, (point.y - surface.rect.y) / zoom);
    const target = targetFromDomHit(await this.runInSurface(surface, code), surface, zoom);
    return target ? { target, surface } : { surface };
  }

  private async selectToken(session: PointSession, token: number): Promise<{ ok: boolean }> {
    const hit = session.hits.get(token);
    if (!hit || session.selected) return { ok: false };
    await this.beginCompose(session, hit.target, hit.surface);
    return { ok: true };
  }

  private async selectRegion(session: PointSession, raw: unknown): Promise<{ ok: boolean }> {
    if (session.selected) return { ok: false };
    const local = normalizeBounds(raw);
    if (!local) return { ok: false };
    const origin = session.display.bounds;
    const bounds = intersectRect({ x: origin.x + local.x, y: origin.y + local.y, width: local.width, height: local.height }, origin);
    if (bounds.width < 4 || bounds.height < 4) return { ok: false };
    // Best-effort: name the app / Helm tab under the region's centre.
    const under = await this.resolveAt(session, { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }).catch((): Resolved => ({}));
    // No element under the centre (empty page area): still name the Helm tab / window it is over.
    const base: Partial<PointTarget> | undefined = under.target ?? (under.surface && {
      appName: under.surface.kind === "shell" ? "Helm" : under.surface.appName ?? hostOf(under.surface.url),
      ...(under.surface.title && { windowTitle: under.surface.title }),
      ...(under.surface.kind === "tab" && { source: "helm-tab" as const, tabId: under.surface.tabId, appId: under.surface.appId, url: under.surface.url }),
    });
    const target: PointTarget = {
      kind: "region",
      source: "region",
      bounds,
      ...(base?.appName && { appName: base.appName }),
      ...(base?.windowTitle && { windowTitle: base.windowTitle }),
      ...(base?.source === "helm-tab" && base.tabId !== undefined && { tabId: base.tabId }),
      ...(base?.source === "helm-tab" && base.appId && { appId: base.appId }),
      ...(base?.source === "helm-tab" && base.url && { url: base.url }),
    };
    const surface = under.surface && rectContains(under.surface.rect, { x: bounds.x, y: bounds.y })
      && rectContains(under.surface.rect, { x: bounds.x + bounds.width - 1, y: bounds.y + bounds.height - 1 }) ? under.surface : undefined;
    await this.beginCompose(session, target, surface);
    return { ok: true };
  }

  private async beginCompose(session: PointSession, target: PointTarget, surface?: Surface): Promise<void> {
    session.selected = { target, ...(surface && { surface }) };
    this.discardScreenshot(session.beforePoint?.screenshot);
    session.beforePoint = undefined;
    session.hits.clear();
    this.setEscape(false);
    // The helper's job is done: stop it now (zero idle cost while you type / read the answer).
    this.helper.stop();
    const origin = { x: session.display.bounds.x, y: session.display.bounds.y };
    if (session.overlay && !session.overlay.isDestroyed()) {
      session.overlay.setIgnoreMouseEvents(true);
      this.setState(session.overlay, {
        mode: "anchored", theme: this.config.theme, isMac: this.isMac,
        anchor: toLocalRect(intersectRect(target.bounds, session.display.bounds), origin),
      } satisfies PointOverlayState);
    }
    const screenshot = await this.capture(session, intersectRect(target.bounds, session.display.bounds), { surface }).catch((error) => {
      diag.warn("app", "point & ask screenshot failed", { error: error instanceof Error ? error.message : String(error) });
      return undefined;
    });
    if (this.session !== session) return;
    if (screenshot) session.selected.screenshot = screenshot;

    const placed = placePopover(target.bounds, COMPOSE_SIZE, session.display.workArea, { gap: POINT_POPOVER_GAP, margin: 0 });
    session.placement = placed.placement;
    const agentRoleId = this.config.agentRoleId && this.config.agents.some((a) => a.id === this.config.agentRoleId)
      ? this.config.agentRoleId : this.config.agents[0]?.id;
    session.popoverState = {
      phase: "compose",
      theme: this.config.theme,
      isMac: this.isMac,
      kind: target.kind,
      appLabel: pointAppLabel(target),
      summary: pointSummary(target),
      snippet: (target.snippet || target.title || "").replace(/\s+/g, " ").trim().slice(0, 90),
      ...(screenshot?.thumbDataUrl && { thumb: screenshot.thumbDataUrl }),
      icon: pointIconKind(target),
      growUp: placed.placement === "above",
      agents: this.config.agents,
      ...(agentRoleId && { agentRoleId }),
      dictationAvailable: this.config.dictationAvailable,
    };
    if (session.popover && !session.popover.isDestroyed()) {
      // Reuse the composer and its unsent text after pointing.
      session.popover.setBounds(placed);
      this.revealPopover(session);
    } else session.popover = this.createPointWindow(session, placed, "popover");
    this.pushPopover(session);
    diag.info("app", "point & ask selected", {
      kind: target.kind, source: target.source, role: target.role, contextChars: target.contextText?.length ?? 0, screenshot: Boolean(screenshot),
    });
  }

  private async send(session: PointSession, rawText: unknown, rawAgent: unknown): Promise<{ ok: boolean; error?: string }> {
    const question = typeof rawText === "string" ? rawText.trim().slice(0, 8000) : "";
    if (!question || session.submitting) return { ok: false };
    if (session.autoCapture) {
      // Enter beat the screen read: give it a moment, then send whatever it has found by then.
      session.submitting = true;
      await Promise.race([session.autoCapture.done, sleep(AUTO_CAPTURE_SEND_WAIT_MS)]);
      session.submitting = false;
      if (this.session !== session) return { ok: false };
      this.endAutoCapture(session);
    }
    const selected = session.selected;
    const state = session.popoverState;
    if (!state || (!selected && state.kind !== "plain")) return { ok: false };
    const main = this.opts.mainWindow();
    if (!main || main.isDestroyed()) {
      state.error = "Helm isn't ready yet. Try again in a moment.";
      this.pushPopover(session);
      return { ok: false, error: state.error };
    }
    if (!session.threadId && typeof rawAgent === "string" && this.config.agents.some((a) => a.id === rawAgent)) session.agentRoleId = rawAgent;
    session.agentRoleId ??= state.agentRoleId;
    session.sent = true;
    main.webContents.send(EVENTS.pointAskSubmit, {
      sessionId: session.id,
      text: question,
      ...(selected && { target: selected.target }),
      ...(selected?.screenshot && { screenshot: this.outgoingScreenshot(session, selected.screenshot) }),
      ...(session.agentRoleId && { agentRoleId: session.agentRoleId }),
      ...(session.threadId && { threadId: session.threadId }),
    });
    const optimistic = { id: `local_${Date.now()}`, role: "owner" as const, text: question };
    const previous = state.chat;
    state.chat = {
      sessionId: session.id,
      phase: "sending",
      messages: [...(previous?.messages ?? []), optimistic],
      ...(previous?.threadId && { threadId: previous.threadId }),
      ...(previous?.agentName && { agentName: previous.agentName }),
      ...(!previous?.agentName && { agentName: this.config.agents.find((a) => a.id === session.agentRoleId)?.name }),
    };
    delete state.error;
    if (state.phase === "compose") {
      state.phase = "chat";
      const popover = session.popover;
      if (popover && !popover.isDestroyed()) {
        const next = resizePopover(popover.getBounds(), CHAT_SIZE, session.display.workArea, { keepBottom: session.placement === "above", margin: 0 });
        popover.setResizable(true);
        popover.setBounds(next);
        popover.setResizable(false);
        try { popover.setAlwaysOnTop(true, "floating"); } catch { /* ignore */ }
      }
      // The question is on its way: drop the anchored highlight, keep only the mini-chat.
      if (session.overlay && !session.overlay.isDestroyed()) {
        const overlay = session.overlay;
        session.overlay = undefined;
        try { overlay.destroy(); } catch { /* ignore */ }
      }
    }
    this.pushPopover(session);
    return { ok: true };
  }

  /** Without the preview; with the PNG while the question has no thread yet, so the renderer can store it on the pod. */
  private outgoingScreenshot(session: PointSession, { thumbDataUrl: _thumb, ...screenshot }: PointScreenshot): DesktopPointAskSubmit["screenshot"] {
    const bytes = session.threadId ? undefined : safe(() => new Uint8Array(readFileSync(screenshot.path)));
    return { ...screenshot, ...(bytes && { bytes }) };
  }

  /** Composer only: grow / shrink the window to the card's natural height (auto-growing input, agent menu). */
  private fitPopover(session: PointSession, rawHeight: unknown): { ok: boolean } {
    const popover = session.popover;
    if (!popover || popover.isDestroyed() || session.popoverState?.phase !== "compose") return { ok: false };
    const size = popoverWindowSize({ width: POINT_COMPOSE_CARD.width, height: composeCardHeight(rawHeight) });
    const current = popover.getBounds();
    if (current.width === size.width && current.height === size.height) return { ok: true };
    const next = resizePopover(current, size, session.display.workArea, { keepBottom: session.placement === "above", margin: 0 });
    popover.setResizable(true);
    popover.setBounds(next);
    popover.setResizable(false);
    return { ok: true };
  }

  private openThread(session: PointSession): { ok: boolean } {
    const main = this.opts.mainWindow();
    if (!session.threadId) return { ok: false };
    if (this.opts.showThread?.(session.threadId)) {
      this.closeSession("opened");
      return { ok: true };
    }
    const poppedAgents = this.opts.focusAgentsWindow?.();
    if (poppedAgents && poppedAgents !== main && !poppedAgents.isDestroyed()) {
      poppedAgents.webContents.send(EVENTS.pointAskOpenThread, { threadId: session.threadId });
      this.closeSession("opened");
      return { ok: true };
    }
    if (!main || main.isDestroyed()) return { ok: false };
    main.webContents.send(EVENTS.pointAskOpenThread, { threadId: session.threadId });
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
    this.closeSession("opened");
    return { ok: true };
  }

  private async openAccessibilitySettings(): Promise<void> {
    this.closeSession("accessibility");
    if (!this.isMac) return;
    try {
      if (this.helper.available) await this.helper.prompt().catch(() => systemPreferences.isTrustedAccessibilityClient(true));
      else systemPreferences.isTrustedAccessibilityClient(true);
    } catch { /* ignore */ }
    this.helper.stop();
    await shell.openExternal(ACCESSIBILITY_SETTINGS_URL).catch(() => {});
  }

  /* ------------------------------ screenshot ----------------------------- */

  /**
   * Save a PNG of a screen rect: from the Helm page itself when `surface` is given, else cropped from `display`.
   * `quiet`: nobody asked for this capture, so skip any way of taking it that would prompt the owner.
   */
  private async capture(
    session: PointSession, rect: PointRect, { surface, display = session.display, quiet }: { surface?: Surface; display?: Display; quiet?: boolean } = {},
  ): Promise<PointScreenshot | undefined> {
    if (rect.width < 2 || rect.height < 2) return undefined;
    let image: NativeImage | undefined;
    if (surface && !surface.contents.isDestroyed()) {
      const local = intersectRect(
        { x: Math.round(rect.x - surface.rect.x), y: Math.round(rect.y - surface.rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        { x: 0, y: 0, width: Math.round(surface.rect.width), height: Math.round(surface.rect.height) },
      );
      if (local.width >= 2 && local.height >= 2) image = await withTimeout(surface.contents.capturePage(local), 1500).catch(() => undefined);
    }
    if ((!image || image.isEmpty()) && (!quiet || this.canCaptureScreenQuietly())) image = await this.captureScreen(session, rect, display);
    if (!image || image.isEmpty()) return undefined;

    const size = image.getSize();
    const longest = Math.max(size.width, size.height);
    if (longest > MAX_SCREENSHOT_EDGE) {
      const scale = MAX_SCREENSHOT_EDGE / longest;
      image = image.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)), quality: "good" });
    }
    const final = image.getSize();
    const png = image.toPNG();
    mkdirSync(this.screenshotDir, { recursive: true });
    const path = join(this.screenshotDir, `${session.id}-${Date.now().toString(36)}.png`);
    writeFileSync(path, png);
    this.pruneScreenshots();
    const thumb = final.height > 40 ? image.resize({ height: 40 }) : image;
    return { path, width: final.width, height: final.height, sizeBytes: png.length, thumbDataUrl: thumb.toDataURL() };
  }

  /** Crop the display from a full-resolution desktop capture (the overlay is content-protected). */
  private async captureScreen(session: PointSession, rect: PointRect, display: Display): Promise<NativeImage | undefined> {
    // macOS: never trigger the Screen Recording prompt from Point & Ask; text context still works.
    if (this.isMac && safe(() => systemPreferences.getMediaAccessStatus("screen")) !== "granted") return undefined;
    const overlay = session.overlay;
    // Linux has no content protection: hide the highlight while capturing.
    const hide = this.platform === "linux" && overlay && !overlay.isDestroyed() && overlay.isVisible();
    if (hide) { overlay.hide(); await sleep(90); }
    try {
      const scale = display.scaleFactor || 1;
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: Math.round(display.size.width * scale), height: Math.round(display.size.height * scale) },
      });
      const source = sources.find((item) => item.display_id === String(display.id)) ?? (sources.length === 1 ? sources[0] : undefined);
      if (!source || source.thumbnail.isEmpty()) return undefined;
      const full = source.thumbnail;
      const fullSize = full.getSize();
      const fx = fullSize.width / display.bounds.width;
      const fy = fullSize.height / display.bounds.height;
      return full.crop({
        x: Math.max(0, Math.round((rect.x - display.bounds.x) * fx)),
        y: Math.max(0, Math.round((rect.y - display.bounds.y) * fy)),
        width: Math.max(1, Math.round(rect.width * fx)),
        height: Math.max(1, Math.round(rect.height * fy)),
      });
    } finally {
      if (hide && !overlay.isDestroyed() && this.session === session) overlay.showInactive();
    }
  }

  private pruneScreenshots(): void {
    try {
      const files = readdirSync(this.screenshotDir).filter((name) => name.endsWith(".png"))
        .map((name) => ({ name, mtime: statSync(join(this.screenshotDir, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      for (const stale of files.slice(KEEP_SCREENSHOTS)) rmSync(join(this.screenshotDir, stale.name), { force: true });
    } catch { /* best effort */ }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.closeSession("dispose");
    this.unregisterHotkey();
    this.helper.stop();
  }
}

function safe<T>(fn: () => T): T | undefined {
  try { return fn(); } catch { return undefined; }
}

const roundRect = (rect: PointRect): PointRect => ({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}
