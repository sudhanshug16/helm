/**
 * System-wide Helm Dictation (Wispr Flow alternative) for Electron main process:
 * - Global hotkey registration (`Alt+Space` default, customizable; bare modifiers like Right Option on macOS via `modifier-hotkey.ts`)
 * - Optional second "Talk to Agent" hotkey (`mode: "agent"`): same capture pipeline, transcript goes to an agent thread
 * - Crash-safe incremental audio spooling to `~/.helm/dictation/recordings/` (2s chunks appended directly to disk so 10m+ recordings are never lost)
 * - Non-focus-stealing draggable floating HUD that remembers its last position
 * - System-wide auto-paste into ANY OS app (with clipboard restore) + direct paste into Helm & embedded Web Apps
 */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  app, BrowserWindow, clipboard, globalShortcut, screen, shell, systemPreferences, type WebContents,
} from "electron";
import type {
  DesktopDictationHudState, DesktopDictationPermissions, DesktopDictationSpool,
} from "../src/lib/desktop-bridge";
import { formatAcceleratorLabel, isSingleModifierShortcut, shortcutsCollide } from "../src/lib/shortcut-recorder";
import { EVENTS } from "./channels";
import { diag } from "./diagnostics";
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

/** Detect the currently focused OS application name (used to adapt dictation tone lightly). */
async function detectFrontmostAppName(): Promise<string | undefined> {
  if (process.platform === "darwin") {
    const res = await runCommand("osascript", ["-e", 'tell application "System Events" to get name of first application process whose frontmost is true'], 1200);
    return res.ok && res.stdout ? res.stdout : undefined;
  }
  if (process.platform === "linux") {
    const res = await runCommand("xdotool", ["getactivewindow", "getwindowname"], 1000);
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

const hudHtml = (nativeDrag: boolean) => `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif; }
  body { display: flex; align-items: center; justify-content: center; }
  #pill {
    ${nativeDrag ? "-webkit-app-region: drag; app-region: drag;" : ""} cursor: grab; user-select: none;
    display: inline-flex; align-items: center; gap: 10px;
    height: 40px; padding: 0 14px; border-radius: 999px;
    background: rgba(15, 17, 23, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45), 0 1px 0 rgba(255, 255, 255, 0.08) inset;
    color: #f4f5f7; font-size: 12px; font-weight: 500;
    letter-spacing: -0.01em; max-width: 340px;
  }
  .grip { width: 8px; height: 14px; flex: none; opacity: .55;
    background: radial-gradient(circle, #e5e7eb 1px, transparent 1.3px) 0 0 / 4px 5px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: #ef4444; }
  .dot.ok { background: #22c55e; }
  .dot.warn { background: #f59e0b; }
  .dot.spin {
    background: transparent; border: 1.75px solid rgba(255,255,255,0.22);
    border-top-color: #60a5fa; animation: spin 0.7s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  .bars { display: flex; align-items: center; gap: 2.5px; height: 18px; }
  .bar { width: 2.5px; border-radius: 2px; background: #e5e7eb; height: 4px; transition: height 55ms ease-out; }
  .label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 220px; }
  .timer { font-variant-numeric: tabular-nums; color: rgba(244,245,247,0.62); font-size: 11px; }
  .badge { display: none; flex-shrink: 0; height: 18px; padding: 0 7px; border-radius: 999px; align-items: center;
    font-size: 10px; font-weight: 600; letter-spacing: 0.01em; color: #ede9fe; background: rgba(139, 92, 246, 0.32); }
  /* Talk to Agent: violet identity so it is never confused with Dictate & Paste (emerald/red). */
  #pill.agent { border-color: rgba(167, 139, 250, 0.55); box-shadow: 0 10px 30px rgba(0,0,0,0.45), 0 0 0 1px rgba(139,92,246,0.25), 0 0 18px rgba(139,92,246,0.35); }
  #pill.agent .badge { display: inline-flex; }
  #pill.agent .dot { background: #8b5cf6; }
  #pill.agent .dot.ok { background: #a78bfa; }
  #pill.agent .dot.warn { background: #f59e0b; }
  #pill.agent .dot.spin { background: transparent; border-top-color: #a78bfa; }
  #pill.agent .bar { background: #c4b5fd; }
</style>
</head>
<body>
  <div id="pill" title="Drag to move">
    <span class="grip" aria-hidden="true"></span>
    <span id="badge" class="badge">Agent</span>
    <span id="dot" class="dot"></span>
    <span id="bars" class="bars" style="display:none">
      <span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span>
    </span>
    <span id="label" class="label">Listening</span>
    <span id="timer" class="timer"></span>
  </div>
  <script>
    const pill = document.getElementById("pill");
    const dot = document.getElementById("dot");
    const bars = document.getElementById("bars");
    const barNodes = [...bars.querySelectorAll(".bar")];
    const label = document.getElementById("label");
    const timer = document.getElementById("timer");
    const weights = [0.45, 0.75, 1.0, 0.85, 0.95, 0.65, 0.4];
    function fmt(ms) {
      const s = Math.max(0, Math.floor((ms || 0) / 1000));
      const m = Math.floor(s / 60);
      return m + ":" + String(s % 60).padStart(2, "0");
    }
    window.__helmHudUpdate = function(state) {
      const phase = state.phase || "idle";
      const agent = state.mode === "agent";
      const who = state.target || "agent";
      pill.className = agent ? "agent" : "";
      if (phase === "listening") {
        dot.className = "dot";
        bars.style.display = "flex";
        const lv = Math.max(0.05, Math.min(1, Number(state.level || 0)));
        barNodes.forEach((b, i) => {
          const jitter = 0.8 + 0.35 * Math.sin(Date.now() / 90 + i * 1.4);
          const h = Math.max(3, Math.min(17, Math.round(3 + lv * 14 * weights[i] * jitter)));
          b.style.height = h + "px";
        });
        label.textContent = state.detail || (agent ? "Listening for " + who + "…" : "Listening");
        timer.textContent = fmt(state.durationMs);
      } else if (phase === "transcribing" || phase === "polishing") {
        dot.className = "dot spin";
        bars.style.display = "none";
        label.textContent = state.detail || (agent ? "Sending to " + who + "…" : phase === "polishing" ? "Polishing…" : "Transcribing…");
        timer.textContent = state.durationMs ? fmt(state.durationMs) : "";
      } else if (phase === "done") {
        dot.className = "dot ok";
        bars.style.display = "none";
        label.textContent = state.detail || (agent ? "Sent to " + who + " ✓" : "Pasted");
        timer.textContent = "";
      } else if (phase === "error") {
        dot.className = "dot warn";
        bars.style.display = "none";
        label.textContent = state.detail || "Saved locally";
        timer.textContent = "";
      }
    };
  </script>
</body>
</html>`;

export interface DictationManagerOptions {
  /** Directory for crash-safe local audio spools (defaults to `~/.helm/dictation/recordings`). */
  spoolDir?: string;
  /** Returns the currently visible native browser tab webContents (if any), for direct paste inside Web Apps. */
  activeBrowserContents?: () => WebContents | undefined;
  /** `app.getAppPath()`, used to find a dev-built `resources/bin/helm-modifier-key`. */
  appRoot?: string;
  /** Override for tests. */
  modifierMonitor?: ModifierHotkeyMonitor;
  /** Override for tests: monitor for a single-modifier Talk to Agent hotkey. */
  agentModifierMonitor?: ModifierHotkeyMonitor;
  /** Override for tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
}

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

/** Keep a dragged pill on its chosen display, even if the display origin changes. */
export function dictationHudPoint(displays: HudDisplay[], active: HudDisplay, [w = 360, h = 56]: number[], saved?: HudPosition) {
  const display = saved && displays.find((d) => d.id === saved.displayId);
  const { x, y, width, height } = (display ?? active).workArea;
  const left = display && Number.isFinite(saved?.left) ? saved!.left : (width - w) / 2;
  const top = display && Number.isFinite(saved?.top) ? saved!.top : height - h - 22;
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
  private hudStart?: Electron.Point;
  private hudPosition?: HudPosition;
  private readonly positionPath: string;
  private hideTimer?: ReturnType<typeof setTimeout>;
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

  private triggerToggle(action: ModifierHotkeyAction = "toggle", mode: DictationHotkeyMode = "dictate"): Promise<void> {
    if (this.disposed || this.win.isDestroyed()) return Promise.resolve();
    const helmFocused = this.win.isFocused();
    // Captured now (in parallel), delivered in order.
    const payload = (async () => {
      if (mode === "agent" && action !== "stop") {
        // Recording start: what the owner was looking at when they pressed the hotkey.
        const view = await this.captureViewInfo();
        return { appName: helmFocused ? "Helm" : view.focusedOsApp, helmFocused, action, mode, view };
      }
      // Stopping needs no target app; skip the osascript round-trip so push-to-talk release is instant.
      const appName = helmFocused ? "Helm" : action === "stop" ? undefined : await detectFrontmostAppName();
      return { appName, helmFocused, action, mode };
    })();
    const send = this.toggleQueue.then(() => payload).then((message) => {
      if (!this.win.isDestroyed()) this.win.webContents.send(EVENTS.dictationToggle, message);
    });
    this.toggleQueue = send.catch(() => {});
    return send;
  }

  /** Helm focus (main or popped-out window) and, when another app is in front, its name + window title. */
  async captureViewInfo(): Promise<DictationViewInfo> {
    const focused = typeof BrowserWindow.getFocusedWindow === "function" ? BrowserWindow.getFocusedWindow() : null;
    const helmFocused = this.win.isFocused() || Boolean(focused && !focused.isDestroyed() && focused !== this.hud);
    if (helmFocused) return { helmFocused };
    const front = await detectFrontmostWindow(this.platform);
    return {
      helmFocused: false,
      ...(front.appName && { focusedOsApp: front.appName }),
      ...(front.windowTitle && { focusedOsWindowTitle: front.windowTitle }),
    };
  }

  /* ---------------------------- floating HUD ---------------------------- */

  private ensureHud(): BrowserWindow {
    if (this.hud && !this.hud.isDestroyed()) return this.hud;
    const hud = new BrowserWindow({
      width: 360,
      height: 56,
      ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      closable: false,
      focusable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    try { hud.setAlwaysOnTop(true, "screen-saver"); } catch { /* linux/win fallback */ }
    if (process.platform === "darwin") {
      // CRITICAL: `skipTransformProcessType: true` prevents Electron from switching Helm's entire macOS
      // activationPolicy from Regular -> Accessory (which hides Helm from the Dock and Cmd+Tab!).
      try { hud.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch { /* ignore */ }
    }
    // Non-focusable X11 windows bypass the window manager's native drag.
    // Keep native drag on Wayland, where the compositor owns positioning.
    const x11 = process.platform === "linux" && (!process.env.WAYLAND_DISPLAY || app.commandLine.getSwitchValue("ozone-platform") === "x11");
    if (x11) {
      let offset: Electron.Point | undefined;
      hud.webContents.on("before-mouse-event", (_, mouse) => {
        if (mouse.type === "mouseDown" && mouse.button === "left") offset = { x: mouse.x, y: mouse.y };
        if (mouse.type === "mouseUp" || mouse.button !== "left") offset = undefined;
        if (offset && mouse.type === "mouseMove" && mouse.globalX != null && mouse.globalY != null) {
          hud.setPosition(Math.round(mouse.globalX - offset.x), Math.round(mouse.globalY - offset.y));
        }
      });
      hud.on("hide", () => { offset = undefined; });
    }
    void hud.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(hudHtml(!x11))}`);
    this.hud = hud;
    return hud;
  }

  private positionHud(hud: BrowserWindow): void {
    try {
      const active = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const point = dictationHudPoint(screen.getAllDisplays(), active, hud.getSize(), this.hudPosition);
      hud.setPosition(point.x, point.y, false);
      this.hudStart = hud.getBounds();
    } catch { /* Some window managers choose the position. */ }
  }

  // Compare once when hiding, so audio level updates never snap a drag back
  // or write preferences on each frame. Until dragged, follow the cursor display.
  private hideHud(): void {
    const hud = this.hud;
    if (!hud || hud.isDestroyed() || !hud.isVisible()) return;
    try {
      const bounds = hud.getBounds();
      if (this.hudStart && (bounds.x !== this.hudStart.x || bounds.y !== this.hudStart.y)) {
        const { id, workArea } = screen.getDisplayMatching(bounds);
        this.hudPosition = { displayId: id, left: bounds.x - workArea.x, top: bounds.y - workArea.y };
        mkdirSync(this.spoolDir, { recursive: true });
        writeFileSync(this.positionPath, JSON.stringify(this.hudPosition));
      }
    } catch { /* Position storage is optional. */ }
    this.hudStart = undefined;
    hud.hide();
  }

  updateHud(state: DesktopDictationHudState): void {
    if (this.disposed) return;
    clearTimeout(this.hideTimer);
    this.setCancelShortcut(state.phase === "listening");

    if (state.phase === "idle") {
      this.hideHud();
      return;
    }

    const hud = this.ensureHud();
    if (!hud.isVisible()) {
      this.positionHud(hud);
      hud.showInactive();
    }
    const payload = JSON.stringify(state.mode === "agent" && !state.target && this.agentName ? { ...state, target: this.agentName } : state);
    if (!hud.webContents.isDestroyed()) {
      void hud.webContents.executeJavaScript(`window.__helmHudUpdate && window.__helmHudUpdate(${payload})`).catch(() => {});
    }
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

    // Inside Helm (main shell input OR embedded Web App / Browser tab): paste directly without needing OS Accessibility!
    if (!this.win.isDestroyed() && this.win.isFocused()) {
      const browserWc = this.opts.activeBrowserContents?.();
      const targetWc = browserWc && !browserWc.isDestroyed() && browserWc.isFocused() ? browserWc : this.win.webContents;
      try {
        targetWc.paste();
        diag.info("dictation", "insert text", { mode: "pasted", target: targetWc === this.win.webContents ? "shell" : "browser-tab", chars: text.length });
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

  /** Bring Helm's main window to the front (Talk to Agent with "Open Helm & show thread after sending"). */
  focusMainWindow(): void {
    if (this.disposed || this.win.isDestroyed()) return;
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
    this.shortcutGeneration++;
    this.unregisterShortcut();
    this.modifierMonitors.dictate.dispose();
    this.modifierMonitors.agent.dispose();
    this.setCancelShortcut(false);
    if (this.hud && !this.hud.isDestroyed()) {
      try { this.hideHud(); this.hud.destroy(); } catch { /* ignore */ }
    }
    this.hud = undefined;
  }
}
