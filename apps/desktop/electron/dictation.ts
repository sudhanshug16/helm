/**
 * System-wide Helm Dictation (Wispr Flow alternative) for Electron main process:
 * - Global hotkey registration (`Alt+Space` default, customizable; bare modifiers like Right Option on macOS via `modifier-hotkey.ts`)
 * - Optional second "Talk to Agent" hotkey (`mode: "agent"`): same capture pipeline, transcript goes to an agent thread
 * - Crash-safe incremental audio spooling to `~/.helm/dictation/recordings/` (2s chunks appended directly to disk so 10m+ recordings are never lost)
 * - Non-focus-stealing draggable floating HUD (Dictation Pill) that remembers its last position, with an
 *   in-pill microphone switcher (temporary override, switchable mid-recording)
 * - System-wide auto-paste into ANY OS app (with clipboard restore) + direct paste into Helm & embedded Web Apps
 */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  app, BrowserWindow, clipboard, globalShortcut, powerSaveBlocker, screen, shell, systemPreferences, type WebContents,
} from "electron";
import type {
  DesktopDictationHudState, DesktopDictationPermissions, DesktopDictationSpool,
} from "../src/lib/desktop-bridge";
import { formatAcceleratorLabel, isSingleModifierShortcut, shortcutsCollide } from "../src/lib/shortcut-recorder";
import { EVENTS } from "./channels";
import { diag } from "./diagnostics";
import { frontmostAppName, preventPanelActivation } from "./mac-panel";
import {
  dictationHudAnchor, dictationHudBounds, dictationHudCanDrag, dictationHudDragMode, dictationHudPopoverHeight,
  HUD_PILL_HEIGHT, HUD_WIDTH, hudHtml, type HudDragLayout, type HudExpansion, type HudRect,
} from "./dictation-hud-html";
import {
  findModifierHotkeyBinary, ModifierHotkeyMonitor, modifierKeyCodeFor, type ModifierHotkeyAction,
} from "./modifier-hotkey";

const MAX_COMPLETED_SPOOLS = 30;

const MIME_EXT: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
};

function mimeToExt(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "audio/webm";
  return MIME_EXT[base] ?? "webm";
}

function runCommand(cmd: string, args: string[], timeoutMs = 4000): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs }, (error, stdout) => {
      resolve({ ok: !error, stdout: String(stdout ?? "").trim() });
    });
  });
}

type RunCommand = typeof runCommand;

/** macOS front app through System Events: a slow round-trip, and slower still after a pause. */
async function systemEventsAppName(run: RunCommand): Promise<string | undefined> {
  const res = await run("osascript", ["-e", 'tell application "System Events" to get name of first application process whose frontmost is true'], 1200);
  return res.ok && res.stdout ? res.stdout : undefined;
}

/** Detect the currently focused OS application name (used to adapt dictation tone lightly). */
async function detectFrontmostAppName(platform: NodeJS.Platform, run: RunCommand): Promise<string | undefined> {
  if (platform === "darwin") return systemEventsAppName(run);
  if (platform === "linux") {
    const res = await run("xdotool", ["getactivewindow", "getwindowname"], 1000);
    return res.ok && res.stdout ? res.stdout.slice(0, 80) : undefined;
  }
  return undefined;
}

/** Frontmost OS app + window title (Talk to Agent context). Every field is best-effort. */
export interface FrontmostWindowInfo {
  appName?: string;
  windowTitle?: string;
}

/**
 * The window title needs Accessibility on macOS; without it System Events throws, which the
 * `try` swallows so the app name still comes back. One osascript round-trip, short timeout.
 */
const FRONTMOST_WINDOW_SCRIPT = [
  'tell application "System Events"',
  "set p to first application process whose frontmost is true",
  "set n to name of p",
  'set t to ""',
  "try",
  "set t to name of front window of p",
  "end try",
  "end tell",
  "return n & linefeed & t",
];

/** Parse `name\ntitle` printed by {@link FRONTMOST_WINDOW_SCRIPT} (missing value / empty → undefined). */
export function parseFrontmostWindowOutput(stdout: string): FrontmostWindowInfo {
  const [rawName = "", ...rest] = stdout.split(/\r?\n/);
  const clean = (value: string, max: number) => {
    const text = value.trim();
    return text && text !== "missing value" ? text.slice(0, max) : undefined;
  };
  const appName = clean(rawName, 200);
  const windowTitle = clean(rest.join(" "), 500);
  return { ...(appName && { appName }), ...(windowTitle && windowTitle !== appName && { windowTitle }) };
}

async function detectFrontmostWindow(platform: NodeJS.Platform): Promise<FrontmostWindowInfo> {
  try {
    if (platform === "darwin") {
      const res = await runCommand("osascript", FRONTMOST_WINDOW_SCRIPT.flatMap((line) => ["-e", line]), 1200);
      return res.ok && res.stdout ? parseFrontmostWindowOutput(res.stdout) : {};
    }
    if (platform === "linux") {
      const [title, pid] = await Promise.all([
        runCommand("xdotool", ["getactivewindow", "getwindowname"], 800),
        runCommand("xdotool", ["getactivewindow", "getwindowpid"], 800),
      ]);
      let appName: string | undefined;
      if (pid.ok && /^\d+$/.test(pid.stdout)) {
        try { appName = readFileSync(`/proc/${pid.stdout}/comm`, "utf8").trim() || undefined; } catch { /* best effort */ }
      }
      const windowTitle = title.ok && title.stdout ? title.stdout.slice(0, 500) : undefined;
      return { ...(appName && { appName }), ...(windowTitle && { windowTitle }) };
    }
  } catch { /* never block Talk to Agent on OS introspection */ }
  return {};
}

/** What the owner was looking at when Talk to Agent started (sent with `mode: "agent"` toggles). */
export interface DictationViewInfo {
  /** Any Helm window (main or a popped-out Web App) is focused. */
  helmFocused: boolean;
  focusedOsApp?: string;
  focusedOsWindowTitle?: string;
}

export interface DictationManagerOptions {
  /** Directory for crash-safe local audio spools (defaults to `~/.helm/dictation/recordings`). */
  spoolDir?: string;
  /** Returns the currently visible native browser tab webContents (if any), for direct paste inside Web Apps. */
  activeBrowserContents?: () => WebContents | undefined;
  /** Bring the window hosting Chat (`section:agents` pop-out or main) to the front for Talk to Agent. */
  focusAgentsWindow?: () => BrowserWindow | undefined;
  /** `app.getAppPath()`, used to find a dev-built `resources/bin/helm-modifier-key`. */
  appRoot?: string;
  /** Override for tests. */
  modifierMonitor?: ModifierHotkeyMonitor;
  /** Override for tests: monitor for a single-modifier Talk to Agent hotkey. */
  agentModifierMonitor?: ModifierHotkeyMonitor;
  /** Override for tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Override for tests: the in-process macOS front app lookup. */
  frontmostAppName?: () => string | undefined;
  /** Override for tests: runs the OS command behind a Dictation front app lookup. */
  runCommand?: RunCommand;
  /** `dist-electron/dictation-hud-preload.cjs`: the pill's mic switcher + drag layout bridge. */
  hudPreloadPath?: string;
  /** Override for tests: builds the HUD window. */
  createHudWindow?: (options: Electron.BrowserWindowConstructorOptions) => BrowserWindow;
  /** Override for tests: display / cursor geometry. */
  screen?: Pick<Electron.Screen, "getAllDisplays" | "getCursorScreenPoint" | "getDisplayNearestPoint" | "getDisplayMatching">;
  /** Override for tests: `BrowserWindow.getFocusedWindow` (the pill follows a focused Helm window's display). */
  getFocusedWindow?: () => BrowserWindow | null;
  /** Override for tests: Electron `powerSaveBlocker` (prevents display sleep / screen lock while dictating). */
  powerSaveBlocker?: Pick<Electron.PowerSaveBlocker, "start" | "stop" | "isStarted">;
  /** Destroy the hidden Dictation HUD window after this many idle ms (0 disables; default 60s). */
  hudIdleDestroyMs?: number;
}

const DEFAULT_HUD_IDLE_DESTROY_MS = 60_000;

/** What the pill page renders (renderer state + main-owned mic list / drag state). */
type HudRenderState = DesktopDictationHudState & { picker?: { open: boolean; direction: "down" | "up" }; dragging?: boolean };

/** Which voice mode a hotkey drives: paste at cursor, or hand the transcript to an agent thread. */
export type DictationHotkeyMode = "dictate" | "agent";

export interface DictationShortcutInput {
  enabled: boolean;
  shortcut: string;
  /** Optional second hotkey for Talk to Agent (empty / omitted = disabled). */
  agentShortcut?: string;
  /** Display name of the target agent (HUD fallback labels). */
  agentName?: string;
}

export interface DictationShortcutRegistration {
  registered: boolean;
  shortcut: string;
  error?: string;
  /** e.g. `permission_denied` when a single-modifier hotkey lacks Accessibility / Input Monitoring. */
  errorCode?: string;
  /** True when every configured hotkey registered (an empty hotkey counts as fine). */
  ok: boolean;
  agentRegistered?: boolean;
  agentShortcut?: string;
  agentError?: string;
  /** `conflict` when it equals the Dictation hotkey; otherwise the same codes as `errorCode`. */
  agentErrorCode?: string;
}

type SlotRegistration = { registered: boolean; error?: string; errorCode?: string };

type HudDisplay = Pick<Electron.Display, "id" | "workArea">;
type HudPosition = { displayId: number; left: number; top: number };

const finiteRect = (value: unknown): HudRect | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const { x, y, width, height } = value as Record<string, unknown>;
  return [x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n))
    ? { x: x as number, y: y as number, width: width as number, height: height as number }
    : undefined;
};

/** Validate the pill page's reported drag layout (page coordinates). */
export function parseHudLayout(value: unknown): HudDragLayout | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { pill, noDrag } = value as { pill?: unknown; noDrag?: unknown };
  const pillRect = finiteRect(pill);
  if (!pillRect || !Array.isArray(noDrag)) return undefined;
  return { pill: pillRect, noDrag: noDrag.slice(0, 16).map(finiteRect).filter((r): r is HudRect => Boolean(r)) };
}

/**
 * Place the pill on the display the owner is working on (`active`). A dragged position is reused
 * only on the display it was saved on; on any other display the pill sits bottom-center, so it never
 * gets stranded on the primary display while the owner works on a secondary one.
 */
export function dictationHudPoint(_displays: HudDisplay[], active: HudDisplay, [w = HUD_WIDTH, h = HUD_PILL_HEIGHT]: number[], saved?: HudPosition) {
  const useSaved = Boolean(saved && saved.displayId === active.id);
  const { x, y, width, height } = active.workArea;
  const left = useSaved && Number.isFinite(saved?.left) ? saved!.left : (width - w) / 2;
  const top = useSaved && Number.isFinite(saved?.top) ? saved!.top : height - h - 22;
  return { x: x + Math.max(0, Math.min(width - w, Math.round(left))), y: y + Math.max(0, Math.min(height - h, Math.round(top))) };
}

export class DictationManager {
  private readonly spoolDir: string;
  /** Accelerators currently bound through `globalShortcut`, per mode. */
  private readonly accelerators: Partial<Record<DictationHotkeyMode, string>> = {};
  private readonly modifierMonitors: Record<DictationHotkeyMode, ModifierHotkeyMonitor>;
  private readonly platform: NodeJS.Platform;
  private agentName?: string;
  private cancelRegistered = false;
  private hud?: BrowserWindow;
  private hudIdleTimer?: ReturnType<typeof setTimeout>;
  /** Pill anchor when the HUD was shown (a moved pill is saved on hide). */
  private hudStart?: Electron.Point;
  private hudPosition?: HudPosition;
  private hudLoaded = false;
  private hudUsesPreload = false;
  /** Latest renderer state (re-pushed when main-owned picker / drag state changes). */
  private hudState?: DesktopDictationHudState;
  /** Open mic list: which way the window grew and by how much (the pill itself never moves). */
  private picker?: HudExpansion;
  private hudLayout?: HudDragLayout;
  /** Pointer drag in progress: cursor offset from the window's top-left; `moved` once past the threshold. */
  private drag?: { offsetX: number; offsetY: number; startX: number; startY: number; moved: boolean };
  private readonly positionPath: string;
  private hideTimer?: ReturnType<typeof setTimeout>;
  /** Active `prevent-display-sleep` blocker ID while dictating / transcribing / polishing so the laptop never locks mid-talk. */
  private sleepBlockerId?: number;
  private disposed = false;
  private shortcutGeneration = 0;

  constructor(private readonly win: BrowserWindow, private readonly opts: DictationManagerOptions = {}) {
    this.spoolDir = opts.spoolDir ?? join(homedir(), ".helm", "dictation", "recordings");
    this.positionPath = join(this.spoolDir, ".hud-position");
    try { this.hudPosition = JSON.parse(readFileSync(this.positionPath, "utf8")); } catch { /* First use. */ }
    this.platform = opts.platform ?? process.platform;
    const monitor = (mode: DictationHotkeyMode) => new ModifierHotkeyMonitor({
      findBinary: () => findModifierHotkeyBinary(opts.appRoot),
      onFailure: (code, error) => {
        console.warn(`[dictation] ${mode} modifier hotkey stopped (${code}): ${error}`);
        diag.warn("dictation", "modifier hotkey stopped", { mode, code, error });
      },
    });
    this.modifierMonitors = {
      dictate: opts.modifierMonitor ?? monitor("dictate"),
      agent: opts.agentModifierMonitor ?? monitor("agent"),
    };
  }

  /* --------------------------- global hotkey ---------------------------- */

  /**
   * (Re)register both global hotkeys: the Dictation hotkey (`mode: "dictate"`) and the optional
   * Talk to Agent hotkey (`mode: "agent"`). Each accepts an Electron accelerator or, on macOS, a bare
   * single modifier (tap toggles, hold is push-to-talk). Identical hotkeys are rejected for the agent.
   */
  async configureShortcut(input: DictationShortcutInput): Promise<DictationShortcutRegistration> {
    const generation = ++this.shortcutGeneration;
    this.unregisterShortcut();
    const accel = (input.shortcut ?? "").trim();
    const agentAccel = (input.agentShortcut ?? "").trim();
    this.agentName = input.agentName?.trim() || undefined;
    if (!input.enabled || this.disposed) {
      return { ok: true, registered: false, shortcut: accel, agentRegistered: false, agentShortcut: agentAccel };
    }

    const primary: SlotRegistration = accel ? await this.registerSlot("dictate", accel, generation) : { registered: false };
    let agent: SlotRegistration = { registered: false };
    if (agentAccel) {
      if (generation !== this.shortcutGeneration) {
        agent = { registered: false, errorCode: "superseded", error: "Hotkey changed while registering." };
      } else if (shortcutsCollide(accel, agentAccel, this.platform === "darwin")) {
        agent = {
          registered: false,
          errorCode: "conflict",
          error: `${formatAcceleratorLabel(agentAccel, this.platform === "darwin")} is already your Dictate & Paste hotkey. Pick a different key for Talk to Agent.`,
        };
      } else {
        agent = await this.registerSlot("agent", agentAccel, generation);
      }
    }

    diag[(!accel || primary.registered) && (!agentAccel || agent.registered) ? "info" : "warn"]("dictation", "hotkeys configured", {
      shortcut: accel, registered: primary.registered, errorCode: primary.errorCode, error: primary.error,
      agentShortcut: agentAccel, agentRegistered: agent.registered, agentErrorCode: agent.errorCode, agentError: agent.error,
    });
    return {
      ok: (!accel || primary.registered) && (!agentAccel || agent.registered),
      registered: primary.registered,
      shortcut: accel,
      ...(primary.error && { error: primary.error }),
      ...(primary.errorCode && { errorCode: primary.errorCode }),
      agentRegistered: agent.registered,
      agentShortcut: agentAccel,
      ...(agent.error && { agentError: agent.error }),
      ...(agent.errorCode && { agentErrorCode: agent.errorCode }),
    };
  }

  private async registerSlot(mode: DictationHotkeyMode, accel: string, generation: number): Promise<SlotRegistration> {
    if (isSingleModifierShortcut(accel)) {
      return this.registerModifierShortcut(mode, accel, generation);
    }
    try {
      const ok = globalShortcut.register(accel, () => {
        void this.triggerToggle("toggle", mode);
      });
      if (!ok) {
        return { registered: false, error: `Shortcut "${accel}" is already claimed by another app.` };
      }
      this.accelerators[mode] = accel;
      return { registered: true };
    } catch (error) {
      return { registered: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Bare modifier (e.g. `RightOption`): tap toggles, hold is push-to-talk. macOS only. */
  private async registerModifierShortcut(mode: DictationHotkeyMode, shortcut: string, generation: number): Promise<SlotRegistration> {
    const isMac = this.platform === "darwin";
    const keyCode = modifierKeyCodeFor(shortcut);
    if (!isMac || keyCode === undefined) {
      return {
        registered: false,
        errorCode: "unsupported_platform",
        error: `${formatAcceleratorLabel(shortcut, isMac)} on its own only works as a hotkey on macOS. Pick a key combination like Alt+Space instead.`,
      };
    }
    const result = await this.modifierMonitors[mode].start(keyCode, (action) => {
      void this.triggerToggle(action, mode);
    });
    if (generation !== this.shortcutGeneration) {
      return { registered: false, errorCode: "superseded", error: "Hotkey changed while registering." };
    }
    return result.ok ? { registered: true } : { registered: false, error: result.error, errorCode: result.code };
  }

  private unregisterShortcut(): void {
    for (const mode of ["dictate", "agent"] as const) {
      this.modifierMonitors[mode].stop();
      const accel = this.accelerators[mode];
      if (accel) {
        try { globalShortcut.unregister(accel); } catch { /* ignore */ }
        delete this.accelerators[mode];
      }
    }
  }

  private setCancelShortcut(active: boolean): void {
    if (active === this.cancelRegistered) return;
    if (active) {
      try {
        this.cancelRegistered = globalShortcut.register("Escape", () => {
          if (!this.win.isDestroyed()) this.win.webContents.send(EVENTS.dictationCancel, {});
        });
      } catch {
        this.cancelRegistered = false;
      }
    } else {
      try { globalShortcut.unregister("Escape"); } catch { /* ignore */ }
      this.cancelRegistered = false;
    }
  }

  /** Toggle IPC sends, in hotkey order (an agent start's OS capture must never land after its stop). */
  private toggleQueue: Promise<unknown> = Promise.resolve();

  /** Focused Helm window (main or a pop-out shell), excluding the floating dictation pill itself. */
  private focusedHelmWindow(): BrowserWindow | undefined {
    const getFocused = this.opts.getFocusedWindow ?? (typeof BrowserWindow.getFocusedWindow === "function" ? () => BrowserWindow.getFocusedWindow() : undefined);
    const focused = getFocused?.() ?? null;
    if (focused && !focused.isDestroyed() && focused !== this.hud) return focused;
    if (!this.win.isDestroyed() && this.win.isFocused()) return this.win;
    return undefined;
  }

  private triggerToggle(action: ModifierHotkeyAction = "toggle", mode: DictationHotkeyMode = "dictate"): Promise<void> {
    if (this.disposed || this.win.isDestroyed()) return Promise.resolve();
    const helmFocused = Boolean(this.focusedHelmWindow());
    const run = this.opts.runCommand ?? runCommand;
    let warmSystemEvents = false;
    // Captured now (in parallel), delivered in order.
    const payload = (async () => {
      if (mode === "agent" && action !== "stop") {
        // Recording start: what the owner was looking at when they pressed the hotkey.
        const view = await this.captureViewInfo();
        return { appName: helmFocused ? "Helm" : view.focusedOsApp, helmFocused, action, mode, view };
      }
      // Stopping needs no target app: the renderer only reads the name when a recording starts. A toggle
      // hotkey pressed while macOS is listening is that stop press too.
      const stopping = action === "stop" || (this.platform === "darwin" && this.hudState?.phase === "listening");
      let appName: string | undefined;
      if (helmFocused) appName = "Helm";
      else if (!stopping) {
        if (this.platform === "darwin") appName = this.nativeFrontmostAppName();
        if (appName) warmSystemEvents = true;
        else appName = await detectFrontmostAppName(this.platform, run);
      }
      return { appName, helmFocused, action, mode };
    })();
    const send = this.toggleQueue.then(() => payload).then((message) => {
      if (this.win.isDestroyed()) return;
      this.win.webContents.send(EVENTS.dictationToggle, message);
      // Pasting goes through System Events, whose first call after a pause is slow. Wake it while the owner
      // talks; the answer is not used.
      if (warmSystemEvents) void systemEventsAppName(run).catch(() => {});
    });
    this.toggleQueue = send.catch(() => {});
    return send;
  }

  private nativeFrontmostAppName(): string | undefined {
    return this.opts.frontmostAppName ? this.opts.frontmostAppName() : frontmostAppName({ appRoot: this.opts.appRoot, platform: this.platform });
  }

  /** Helm focus (main or popped-out window) and, when another app is in front, its name + window title. */
  async captureViewInfo(): Promise<DictationViewInfo> {
    const helmFocused = Boolean(this.focusedHelmWindow());
    if (helmFocused) return { helmFocused };
    const front = await detectFrontmostWindow(this.platform);
    return {
      helmFocused: false,
      ...(front.appName && { focusedOsApp: front.appName }),
      ...(front.windowTitle && { focusedOsWindowTitle: front.windowTitle }),
    };
  }

  /* ---------------------------- floating HUD ---------------------------- */
  //
  // The Dictation Pill must never activate Helm: clicking or dragging it while dictating into Chrome,
  // Slack or Terminal leaves that app frontmost. So the HUD is a non-activating, never-focusable panel
  // (`type: "panel"` on macOS), shown with `showInactive()`, never `focus()`ed, with no native menus
  // (the mic list renders inside the panel) and no Chromium drag region: on macOS `app-region: drag`
  // runs `performWindowDragWithEvent:`, which activates the app and raises the main window. Instead
  // the pill is moved here from its own mouse events (`before-mouse-event` + `setPosition`).

  private get screenApi(): NonNullable<DictationManagerOptions["screen"]> {
    return this.opts.screen ?? screen;
  }

  /** HUD window options: a transparent, non-activating, never-focusable floating panel. */
  hudWindowOptions(): Electron.BrowserWindowConstructorOptions {
    const preload = this.opts.hudPreloadPath && existsSync(this.opts.hudPreloadPath) ? this.opts.hudPreloadPath : undefined;
    return {
      width: HUD_WIDTH,
      height: HUD_PILL_HEIGHT,
      ...(this.platform === "darwin" ? { type: "panel" as const } : {}),
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      closable: false,
      focusable: false,
      // macOS: the first click on the (never key) panel reaches the page, so one click opens the mic list.
      acceptFirstMouse: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        ...(preload && { preload }),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    };
  }

  private ensureHud(): BrowserWindow {
    if (this.hud && !this.hud.isDestroyed()) return this.hud;
    const options = this.hudWindowOptions();
    const hud = this.opts.createHudWindow ? this.opts.createHudWindow(options) : new BrowserWindow(options);
    this.hudUsesPreload = Boolean(options.webPreferences?.preload);
    this.hudLoaded = false;
    this.hudLayout = undefined;
    this.picker = undefined;
    this.drag = undefined;
    // Before the first `showInactive()`: on macOS 26+ an Electron 45 panel still activates Helm when
    // clicked unless the window prevents activation natively (`mac-panel.ts`, electron/electron#53889).
    if (this.platform === "darwin") preventPanelActivation(hud, { appRoot: this.opts.appRoot, platform: this.platform });
    try { hud.setAlwaysOnTop(true, "screen-saver"); } catch { /* linux/win fallback */ }
    if (this.platform === "darwin") {
      // CRITICAL: `skipTransformProcessType: true` prevents Electron from switching Helm's entire macOS
      // activationPolicy from Regular -> Accessory (which hides Helm from the Dock and Cmd+Tab!).
      try { hud.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch { /* ignore */ }
    }
    const dragMode = dictationHudDragMode(this.platform, {
      waylandDisplay: process.env.WAYLAND_DISPLAY,
      ozonePlatform: app.commandLine?.getSwitchValue?.("ozone-platform"),
    });
    if (dragMode === "pointer") {
      hud.webContents.on("before-mouse-event", (_event, mouse) => this.onHudMouse(hud, mouse));
    }
    hud.on("hide", () => { this.endDrag(); });
    hud.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    hud.webContents.on("will-navigate", (event) => event.preventDefault());
    hud.webContents.on("did-finish-load", () => {
      this.hudLoaded = true;
      this.pushHud();
    });
    void hud.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(hudHtml(dragMode === "native"))}`).catch(() => {});
    this.hud = hud;
    return hud;
  }

  /** Pointer drag: starts only on the pill (never the mic button / list) and moves the window itself. */
  private onHudMouse(hud: BrowserWindow, mouse: Electron.MouseInputEvent): void {
    if (hud.isDestroyed()) return;
    if (mouse.type === "mouseDown") {
      if (mouse.button !== "left" || !dictationHudCanDrag(mouse.x, mouse.y, this.hudLayout)) {
        this.endDrag();
        return;
      }
      const cursor = this.cursorPoint(mouse);
      const [x = 0, y = 0] = hud.getPosition();
      this.drag = { offsetX: cursor.x - x, offsetY: cursor.y - y, startX: cursor.x, startY: cursor.y, moved: false };
      return;
    }
    const drag = this.drag;
    if (!drag) return;
    const pressed = mouse.button === "left" || Boolean(mouse.modifiers?.includes("leftbuttondown"));
    if (mouse.type === "mouseUp" || (mouse.type === "mouseMove" && !pressed)) {
      this.endDrag();
      return;
    }
    if (mouse.type !== "mouseMove") return;
    const cursor = this.cursorPoint(mouse);
    if (!drag.moved) {
      // A click (with a little jitter) on the pill never nudges it.
      if (Math.abs(cursor.x - drag.startX) < 3 && Math.abs(cursor.y - drag.startY) < 3) return;
      drag.moved = true;
      this.pushHud();
    }
    hud.setPosition(Math.round(cursor.x - drag.offsetX), Math.round(cursor.y - drag.offsetY), false);
  }

  private cursorPoint(mouse: Electron.MouseInputEvent): Electron.Point {
    try {
      const point = this.screenApi.getCursorScreenPoint();
      if (Number.isFinite(point?.x) && Number.isFinite(point?.y)) return point;
    } catch { /* fall back to the event's screen position */ }
    return { x: mouse.globalX ?? mouse.x, y: mouse.globalY ?? mouse.y };
  }

  private endDrag(): void {
    const moved = this.drag?.moved;
    this.drag = undefined;
    if (moved) this.pushHud();
  }

  private setHudBounds(hud: BrowserWindow, rect: HudRect): void {
    // Non-resizable windows still take programmatic bounds (Electron updates the size limits too).
    try {
      hud.setBounds({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }, false);
    } catch { /* Some window managers choose the geometry. */ }
  }

  /** Screen top-left of the pill row (not of an upward-expanded window). */
  private hudAnchor(hud: BrowserWindow): Electron.Point {
    const [x = 0, y = 0] = hud.getPosition();
    return dictationHudAnchor({ x, y }, this.picker);
  }

  /** The display the owner is working on: a focused Helm window's display, else the cursor's. */
  private activeDisplay(): Electron.Display {
    const scr = this.screenApi;
    const focused = this.focusedHelmWindow();
    if (focused) {
      try { return scr.getDisplayMatching(focused.getBounds()); } catch { /* fall back to the cursor */ }
    }
    return scr.getDisplayNearestPoint(scr.getCursorScreenPoint());
  }

  private positionHud(hud: BrowserWindow): void {
    try {
      const scr = this.screenApi;
      const active = this.activeDisplay();
      const point = dictationHudPoint(scr.getAllDisplays(), active, [HUD_WIDTH, HUD_PILL_HEIGHT], this.hudPosition);
      this.setHudBounds(hud, { ...point, width: HUD_WIDTH, height: HUD_PILL_HEIGHT });
      this.hudStart = this.hudAnchor(hud);
    } catch { /* Some window managers choose the position. */ }
  }

  /** Save the pill's position if the owner dragged it since it was placed (ignoring 1-2px Retina rounding). */
  private rememberHudDrag(anchor: Electron.Point): void {
    try {
      const start = this.hudStart;
      if (start && (Math.abs(anchor.x - start.x) > 2 || Math.abs(anchor.y - start.y) > 2)) {
        const { id, workArea } = this.screenApi.getDisplayMatching({ ...anchor, width: HUD_WIDTH, height: HUD_PILL_HEIGHT });
        this.hudPosition = { displayId: id, left: anchor.x - workArea.x, top: anchor.y - workArea.y };
        mkdirSync(this.spoolDir, { recursive: true });
        writeFileSync(this.positionPath, JSON.stringify(this.hudPosition));
      }
    } catch { /* Position storage is optional. */ }
  }

  // Compare once when hiding, so audio level updates never snap a drag back
  // or write preferences on each frame. Until dragged, follow the active display.
  private hideHud(): void {
    const hud = this.hud;
    this.endDrag();
    if (!hud || hud.isDestroyed() || !hud.isVisible()) {
      this.picker = undefined;
      return;
    }
    // The pill's anchor, even when hidden with the mic list open above it.
    const anchor = this.hudAnchor(hud);
    this.rememberHudDrag(anchor);
    this.hudStart = undefined;
    hud.hide();
    if (this.picker) {
      // Collapse while hidden so the next show starts as a plain pill.
      this.picker = undefined;
      this.setHudBounds(hud, { ...anchor, width: HUD_WIDTH, height: HUD_PILL_HEIGHT });
    }
    this.scheduleHudIdleDestroy();
  }

  private scheduleHudIdleDestroy(): void {
    const delay = this.opts.hudIdleDestroyMs ?? DEFAULT_HUD_IDLE_DESTROY_MS;
    if (delay <= 0 || this.disposed) return;
    if (this.hudIdleTimer) clearTimeout(this.hudIdleTimer);
    this.hudIdleTimer = setTimeout(() => {
      this.hudIdleTimer = undefined;
      const hud = this.hud;
      if (this.disposed || !hud || hud.isDestroyed() || hud.isVisible()) return;
      this.hud = undefined;
      this.hudLoaded = false;
      this.hudLayout = undefined;
      this.picker = undefined;
      try { hud.destroy(); } catch { /* ignore */ }
    }, delay);
    this.hudIdleTimer.unref?.();
  }

  /** Grow the HUD for the mic list (down, or up near the screen bottom) / shrink it back; the pill stays put. */
  private layoutPicker(open: boolean): void {
    const hud = this.hud;
    if (!hud || hud.isDestroyed()) return;
    const anchor = this.hudAnchor(hud);
    if (!open) {
      if (!this.picker) return;
      this.pickerDirection = this.picker.direction;
      this.picker = undefined;
      // Tell the page first (it hides the list in place), then shrink around the unmoved pill.
      this.pushHud();
      this.setHudBounds(hud, { ...anchor, width: HUD_WIDTH, height: HUD_PILL_HEIGHT });
      return;
    }
    const mic = this.hudState?.mic;
    const popoverHeight = dictationHudPopoverHeight(mic?.devices.length ?? 0, Boolean(mic?.isTemporary || mic?.error));
    if (this.picker?.popoverHeight === popoverHeight) return;
    let workArea: HudRect;
    try {
      workArea = this.screenApi.getDisplayMatching({ ...anchor, width: HUD_WIDTH, height: HUD_PILL_HEIGHT }).workArea;
    } catch {
      workArea = { x: anchor.x, y: anchor.y, width: HUD_WIDTH, height: HUD_PILL_HEIGHT + popoverHeight };
    }
    const bounds = dictationHudBounds(anchor, workArea, popoverHeight);
    this.picker = { direction: bounds.direction, popoverHeight };
    this.pickerDirection = bounds.direction;
    // Page first (an upward list lays out above the pill), then grow the window around it.
    this.pushHud();
    this.setHudBounds(hud, bounds);
  }

  private pickerDirection: HudExpansion["direction"] = "down";

  private togglePicker(open: boolean): void {
    if (open) {
      if (this.hudState?.phase !== "listening" || !this.hudState.mic?.devices.length) return;
      // Fresh device list (headphones connected since recording started).
      if (!this.win.isDestroyed()) this.win.webContents.send(EVENTS.dictationRequestMics, {});
    }
    this.layoutPicker(open);
  }

  /** A user action from the pill page (`dictation-hud-preload.ts`). Only the HUD's own page is accepted. */
  handleHudAction(sender: WebContents, action: unknown): void {
    const hud = this.hud;
    if (this.disposed || !hud || hud.isDestroyed() || sender !== hud.webContents) return;
    if (!action || typeof action !== "object") return;
    const input = action as { op?: unknown; deviceId?: unknown };
    switch (input.op) {
      case "layout": {
        const layout = parseHudLayout(action);
        if (layout) this.hudLayout = layout;
        return;
      }
      case "toggle-mics":
        this.togglePicker(!this.picker);
        return;
      case "close-mics":
        this.togglePicker(false);
        return;
      case "select-mic": {
        const deviceId = input.deviceId;
        if (deviceId !== null && (typeof deviceId !== "string" || !deviceId || deviceId.length > 512)) return;
        this.togglePicker(false);
        if (!this.win.isDestroyed()) this.win.webContents.send(EVENTS.dictationSelectMic, { deviceId });
        diag.info("dictation", "pill mic selected", { temporary: deviceId !== null, recording: this.hudState?.phase === "listening" });
        return;
      }
      default:
    }
  }

  private pushHud(): void {
    const hud = this.hud;
    const state = this.hudState;
    if (!hud || hud.isDestroyed() || !state || !this.hudLoaded || hud.webContents.isDestroyed()) return;
    const payload: HudRenderState = {
      ...state,
      ...(state.mode === "agent" && !state.target && this.agentName && { target: this.agentName }),
      picker: { open: Boolean(this.picker), direction: this.picker?.direction ?? this.pickerDirection },
      ...(this.drag?.moved && { dragging: true }),
    };
    if (this.hudUsesPreload) {
      hud.webContents.send(EVENTS.dictationHudState, payload);
    } else {
      // No preload (stale dev build): render state only.
      void hud.webContents.executeJavaScript(`window.__helmHudUpdate && window.__helmHudUpdate(${JSON.stringify(payload)})`).catch(() => {});
    }
  }

  private get powerSaveBlockerApi() {
    return this.opts.powerSaveBlocker ?? powerSaveBlocker;
  }

  /** Hold a `prevent-display-sleep` OS assertion while dictating so long talks never dim or lock the screen. */
  private setSleepBlocked(active: boolean): void {
    const api = this.powerSaveBlockerApi;
    if (!api) return;
    if (active) {
      if (this.sleepBlockerId !== undefined) return;
      try {
        this.sleepBlockerId = api.start("prevent-display-sleep");
        diag.info("dictation", "display sleep blocked", { id: this.sleepBlockerId });
      } catch { /* ignore in test/headless stubs */ }
      return;
    }
    const id = this.sleepBlockerId;
    if (id === undefined) return;
    this.sleepBlockerId = undefined;
    try {
      if (api.isStarted(id)) api.stop(id);
      diag.info("dictation", "display sleep unblocked", { id });
    } catch { /* ignore */ }
  }

  updateHud(state: DesktopDictationHudState): void {
    if (this.disposed) return;
    clearTimeout(this.hideTimer);
    this.setCancelShortcut(state.phase === "listening");
    this.setSleepBlocked(state.phase === "listening" || state.phase === "transcribing" || state.phase === "polishing");

    if (state.phase === "idle") {
      this.hudState = state;
      this.hideHud();
      return;
    }

    if (this.hudIdleTimer) {
      clearTimeout(this.hudIdleTimer);
      this.hudIdleTimer = undefined;
    }

    const previousPhase = this.hudState?.phase;
    this.hudState = state;
    const hud = this.ensureHud();
    const visible = hud.isVisible();
    // A new recording while the pill still lingers from the last one (`done` timer) starts over on the
    // display / Space the owner is on now.
    const restart = visible && state.phase === "listening" && previousPhase !== "listening" && this.platform === "darwin";
    if (!visible || restart) {
      if (restart) {
        this.endDrag();
        this.rememberHudDrag(this.hudAnchor(hud));
      }
      this.picker = undefined;
      this.positionHud(hud);
      if (this.platform === "darwin") {
        // Re-join the current Space (incl. full-screen Spaces / secondary Desktops) before showing, so
        // macOS renders the pill where the owner is instead of on the Space it was first shown on.
        try { hud.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch { /* ignore */ }
        try { hud.setAlwaysOnTop(true, "screen-saver"); } catch { /* ignore */ }
      }
      hud.showInactive();
    }
    if (this.picker) {
      // Recording ended (or every mic vanished): close the list. Else resize for a changed device list.
      this.layoutPicker(state.phase === "listening" && Boolean(state.mic?.devices.length));
    }
    this.pushHud();
    if (state.phase === "done" || state.phase === "error") {
      this.hideTimer = setTimeout(() => {
        this.hideHud();
      }, state.phase === "error" ? 3200 : state.mode === "agent" ? 2000 : 1400);
    }
  }

  /* --------------------- crash-safe local audio spool ------------------- */

  private metaPath(id: string): string {
    return join(this.spoolDir, `${id}.json`);
  }

  private safeId(raw: string): string {
    const clean = raw.replace(/[^a-zA-Z0-9_-]/g, "");
    if (!clean) throw new Error("Invalid dictation spool id");
    return clean;
  }

  startSpool(input: { id: string; mimeType: string; appName?: string }): DesktopDictationSpool {
    mkdirSync(this.spoolDir, { recursive: true });
    const id = this.safeId(input.id);
    const ext = mimeToExt(input.mimeType);
    const audioPath = join(this.spoolDir, `${id}.${ext}`);
    writeFileSync(audioPath, Buffer.alloc(0));
    const now = new Date().toISOString();
    const meta: DesktopDictationSpool = {
      id,
      status: "recording",
      audioPath,
      mimeType: input.mimeType,
      bytes: 0,
      durationMs: 0,
      ...(input.appName && { appName: input.appName }),
      createdAt: now,
      updatedAt: now,
    };
    writeFileSync(this.metaPath(id), JSON.stringify(meta, null, 2));
    diag.info("dictation", "recording started", { spoolId: id, mimeType: input.mimeType });
    return meta;
  }

  appendSpoolChunk(input: { id: string; chunkBase64: string; durationMs: number }): { bytes: number } {
    const id = this.safeId(input.id);
    const mp = this.metaPath(id);
    if (!existsSync(mp)) throw new Error(`Spool ${id} does not exist`);
    const meta = JSON.parse(readFileSync(mp, "utf8")) as DesktopDictationSpool;
    const buf = Buffer.from(input.chunkBase64, "base64");
    appendFileSync(meta.audioPath, buf);
    meta.bytes += buf.length;
    meta.durationMs = Math.max(meta.durationMs, input.durationMs);
    meta.updatedAt = new Date().toISOString();
    writeFileSync(mp, JSON.stringify(meta, null, 2));
    return { bytes: meta.bytes };
  }

  finishSpool(input: { id: string; durationMs: number }): { spool: DesktopDictationSpool; audioBase64: string } {
    const id = this.safeId(input.id);
    const mp = this.metaPath(id);
    if (!existsSync(mp)) throw new Error(`Spool ${id} does not exist`);
    const meta = JSON.parse(readFileSync(mp, "utf8")) as DesktopDictationSpool;
    meta.status = "pending";
    meta.durationMs = Math.max(meta.durationMs, input.durationMs);
    meta.updatedAt = new Date().toISOString();
    writeFileSync(mp, JSON.stringify(meta, null, 2));
    const audioBase64 = existsSync(meta.audioPath) ? readFileSync(meta.audioPath).toString("base64") : "";
    diag.info("dictation", "recording stopped", { spoolId: id, durationMs: meta.durationMs, audioBytes: meta.bytes, mimeType: meta.mimeType });
    return { spool: meta, audioBase64 };
  }

  markSpool(input: { id: string; status: DesktopDictationSpool["status"]; text?: string; rawText?: string; error?: string }): DesktopDictationSpool | undefined {
    const id = this.safeId(input.id);
    const mp = this.metaPath(id);
    if (!existsSync(mp)) return undefined;
    const meta = JSON.parse(readFileSync(mp, "utf8")) as DesktopDictationSpool;
    meta.status = input.status;
    if (input.text !== undefined) meta.text = input.text;
    if (input.rawText !== undefined) meta.rawText = input.rawText;
    meta.error = input.error;
    meta.updatedAt = new Date().toISOString();
    writeFileSync(mp, JSON.stringify(meta, null, 2));
    // Lengths only: transcript text never reaches the diagnostic log.
    diag[input.error ? "warn" : "info"]("dictation", "recording status", {
      spoolId: id, status: input.status, ...(input.error && { error: input.error }),
      ...(input.text !== undefined && { textChars: input.text.length }), ...(input.rawText !== undefined && { rawChars: input.rawText.length }),
    });
    if (input.status === "completed") this.pruneCompletedSpools();
    return meta;
  }

  deleteSpool(idRaw: string): { ok: true } {
    const id = this.safeId(idRaw);
    const mp = this.metaPath(id);
    if (existsSync(mp)) {
      try {
        const meta = JSON.parse(readFileSync(mp, "utf8")) as DesktopDictationSpool;
        if (meta.audioPath && existsSync(meta.audioPath)) rmSync(meta.audioPath, { force: true });
      } catch { /* ignore */ }
      rmSync(mp, { force: true });
    }
    return { ok: true };
  }

  listSpools(): DesktopDictationSpool[] {
    if (!existsSync(this.spoolDir)) return [];
    const items: DesktopDictationSpool[] = [];
    for (const file of readdirSync(this.spoolDir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const meta = JSON.parse(readFileSync(join(this.spoolDir, file), "utf8")) as DesktopDictationSpool;
        if (meta.audioPath && existsSync(meta.audioPath)) items.push(meta);
      } catch { /* skip corrupt entry */ }
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  readSpoolAudio(idRaw: string): { spool: DesktopDictationSpool; audioBase64: string } {
    const id = this.safeId(idRaw);
    const mp = this.metaPath(id);
    if (!existsSync(mp)) throw new Error(`Saved recording ${id} not found.`);
    const meta = JSON.parse(readFileSync(mp, "utf8")) as DesktopDictationSpool;
    if (!existsSync(meta.audioPath)) throw new Error(`Audio file for ${id} is missing.`);
    return { spool: meta, audioBase64: readFileSync(meta.audioPath).toString("base64") };
  }

  private pruneCompletedSpools(): void {
    const completed = this.listSpools().filter((item) => item.status === "completed");
    for (const stale of completed.slice(MAX_COMPLETED_SPOOLS)) {
      this.deleteSpool(stale.id);
    }
  }

  /* --------------------- OS-wide paste & permissions -------------------- */

  async insertText(input: { text: string; autoPaste: boolean; restoreClipboard: boolean }): Promise<{ mode: "pasted" | "copied"; needsAccessibility?: boolean }> {
    const text = input.text;
    if (!text) return { mode: "copied" };
    const previous = input.restoreClipboard ? await clipboard.readText() : undefined;
    clipboard.writeText(text);

    if (!input.autoPaste) return { mode: "copied" };

    // Inside Helm (main shell, popped-out shell, OR embedded Web App / Browser tab): paste directly without needing OS Accessibility!
    const focusedHelm = this.focusedHelmWindow();
    if (focusedHelm) {
      const browserWc = this.opts.activeBrowserContents?.();
      const targetWc = browserWc && !browserWc.isDestroyed() && browserWc.isFocused() ? browserWc : focusedHelm.webContents;
      try {
        targetWc.paste();
        diag.info("dictation", "insert text", { mode: "pasted", target: targetWc === focusedHelm.webContents ? "shell" : "browser-tab", chars: text.length });
        if (input.restoreClipboard && previous !== undefined) {
          setTimeout(() => {
            void Promise.resolve(clipboard.readText()).then((cur) => { if (cur === text) clipboard.writeText(previous); }, () => {});
          }, 220);
        }
        return { mode: "pasted" };
      } catch { /* fall through to OS paste */ }
    }

    // System-wide paste into any focused external OS application:
    let pasted = false;
    let needsAccessibility = false;
    if (process.platform === "darwin") {
      const trusted = systemPreferences.isTrustedAccessibilityClient(false);
      if (!trusted) {
        needsAccessibility = true;
      } else {
        const res = await runCommand("osascript", ["-e", 'tell application "System Events" to keystroke "v" using command down'], 2500);
        pasted = res.ok;
      }
    } else if (process.platform === "linux") {
      const xdo = await runCommand("xdotool", ["key", "--clearmodifiers", "ctrl+v"], 2000);
      if (xdo.ok) pasted = true;
      else {
        const wt = await runCommand("wtype", ["-M", "ctrl", "v", "-m", "ctrl"], 2000);
        pasted = wt.ok;
      }
    } else if (process.platform === "win32") {
      const ps = await runCommand("powershell", ["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('^v')"], 3000);
      pasted = ps.ok;
    }

    if (pasted && input.restoreClipboard && previous !== undefined) {
      setTimeout(() => {
        void Promise.resolve(clipboard.readText()).then((cur) => { if (cur === text) clipboard.writeText(previous); }, () => {});
      }, 280);
    }

    diag[pasted ? "info" : "warn"]("dictation", "insert text", {
      mode: pasted ? "pasted" : "copied", target: "os", platform: process.platform, chars: text.length, needsAccessibility,
    });
    return pasted ? { mode: "pasted" } : { mode: "copied", ...(needsAccessibility && { needsAccessibility: true }) };
  }

  /** Bring Helm's Chat window (popped-out Chat or main) to the front (Talk to Agent "Open Helm & show thread"). */
  focusMainWindow(): void {
    if (this.disposed) return;
    if (this.opts.focusAgentsWindow?.()) return;
    if (this.win.isDestroyed()) return;
    if (this.win.isMinimized()) this.win.restore();
    this.win.show();
    this.win.focus();
  }

  getPermissions(): DesktopDictationPermissions {
    if (process.platform === "darwin") {
      const mic = systemPreferences.getMediaAccessStatus("microphone");
      const accessibility = systemPreferences.isTrustedAccessibilityClient(false);
      return { platform: process.platform, microphone: mic, accessibility };
    }
    return { platform: process.platform, microphone: "granted", accessibility: true };
  }

  async requestPermission(kind: "microphone" | "accessibility"): Promise<DesktopDictationPermissions> {
    diag.info("dictation", "permission requested", { kind });
    if (process.platform === "darwin") {
      if (kind === "microphone") {
        await systemPreferences.askForMediaAccess("microphone").catch(() => false);
      } else {
        systemPreferences.isTrustedAccessibilityClient(true);
        void shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility").catch(() => {});
      }
    }
    return this.getPermissions();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.hideTimer);
    if (this.hudIdleTimer) {
      clearTimeout(this.hudIdleTimer);
      this.hudIdleTimer = undefined;
    }
    this.shortcutGeneration++;
    this.unregisterShortcut();
    this.modifierMonitors.dictate.dispose();
    this.modifierMonitors.agent.dispose();
    this.setCancelShortcut(false);
    this.setSleepBlocked(false);
    if (this.hud && !this.hud.isDestroyed()) {
      try { this.hideHud(); this.hud.destroy(); } catch { /* ignore */ }
    }
    this.hud = undefined;
  }
}
