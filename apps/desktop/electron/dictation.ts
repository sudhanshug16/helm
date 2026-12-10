/**
 * System-wide Helm Dictation (Wispr Flow alternative) for Electron main process:
 * - Global hotkey registration (`Alt+Space` default, customizable; bare modifiers like Right Option on macOS via `modifier-hotkey.ts`)
 * - Crash-safe incremental audio spooling to `~/.helm/dictation/recordings/` (2s chunks appended directly to disk so 10m+ recordings are never lost)
 * - Non-focus-stealing floating HUD pill at the bottom of the active display
 * - System-wide auto-paste into ANY OS app (with clipboard restore) + direct paste into Helm & embedded Web Apps
 */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  BrowserWindow, clipboard, globalShortcut, screen, shell, systemPreferences, type WebContents,
} from "electron";
import type {
  DesktopDictationHudState, DesktopDictationPermissions, DesktopDictationSpool,
} from "../src/lib/desktop-bridge";
import { formatAcceleratorLabel, isSingleModifierShortcut } from "../src/lib/shortcut-recorder";
import { EVENTS } from "./channels";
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

const HUD_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif; }
  body { display: flex; align-items: center; justify-content: center; }
  #pill {
    display: inline-flex; align-items: center; gap: 10px;
    height: 40px; padding: 0 14px; border-radius: 999px;
    background: rgba(15, 17, 23, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45), 0 1px 0 rgba(255, 255, 255, 0.08) inset;
    color: #f4f5f7; font-size: 12px; font-weight: 500;
    letter-spacing: -0.01em; max-width: 340px;
  }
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
</style>
</head>
<body>
  <div id="pill">
    <span id="dot" class="dot"></span>
    <span id="bars" class="bars" style="display:none">
      <span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span><span class="bar"></span>
    </span>
    <span id="label" class="label">Listening</span>
    <span id="timer" class="timer"></span>
  </div>
  <script>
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
      if (phase === "listening") {
        dot.className = "dot";
        bars.style.display = "flex";
        const lv = Math.max(0.05, Math.min(1, Number(state.level || 0)));
        barNodes.forEach((b, i) => {
          const jitter = 0.8 + 0.35 * Math.sin(Date.now() / 90 + i * 1.4);
          const h = Math.max(3, Math.min(17, Math.round(3 + lv * 14 * weights[i] * jitter)));
          b.style.height = h + "px";
        });
        label.textContent = state.detail || "Listening";
        timer.textContent = fmt(state.durationMs);
      } else if (phase === "transcribing" || phase === "polishing") {
        dot.className = "dot spin";
        bars.style.display = "none";
        label.textContent = state.detail || (phase === "polishing" ? "Polishing…" : "Transcribing…");
        timer.textContent = state.durationMs ? fmt(state.durationMs) : "";
      } else if (phase === "done") {
        dot.className = "dot ok";
        bars.style.display = "none";
        label.textContent = state.detail || "Pasted";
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
}

export interface DictationShortcutRegistration {
  registered: boolean;
  shortcut: string;
  error?: string;
  /** e.g. `permission_denied` when a single-modifier hotkey lacks Accessibility / Input Monitoring. */
  errorCode?: string;
}

export class DictationManager {
  private readonly spoolDir: string;
  private shortcut?: string;
  private cancelRegistered = false;
  private hud?: BrowserWindow;
  private hideTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private readonly modifierMonitor: ModifierHotkeyMonitor;
  private shortcutGeneration = 0;

  constructor(private readonly win: BrowserWindow, private readonly opts: DictationManagerOptions = {}) {
    this.spoolDir = opts.spoolDir ?? join(homedir(), ".helm", "dictation", "recordings");
    this.modifierMonitor = opts.modifierMonitor ?? new ModifierHotkeyMonitor({
      findBinary: () => findModifierHotkeyBinary(opts.appRoot),
      onFailure: (code, error) => console.warn(`[dictation] modifier hotkey stopped (${code}): ${error}`),
    });
  }

  /* --------------------------- global hotkey ---------------------------- */

  async configureShortcut(input: { enabled: boolean; shortcut: string }): Promise<DictationShortcutRegistration> {
    const generation = ++this.shortcutGeneration;
    this.unregisterShortcut();
    const accel = input.shortcut.trim();
    if (!input.enabled || !accel || this.disposed) {
      return { registered: false, shortcut: accel };
    }
    if (isSingleModifierShortcut(accel)) {
      return this.registerModifierShortcut(accel, generation);
    }
    try {
      const ok = globalShortcut.register(accel, () => {
        void this.triggerToggle();
      });
      if (!ok) {
        return { registered: false, shortcut: accel, error: `Shortcut "${accel}" is already claimed by another app.` };
      }
      this.shortcut = accel;
      return { registered: true, shortcut: accel };
    } catch (error) {
      return { registered: false, shortcut: accel, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Bare modifier (e.g. `RightOption`): tap toggles, hold is push-to-talk. macOS only. */
  private async registerModifierShortcut(shortcut: string, generation: number): Promise<DictationShortcutRegistration> {
    const isMac = process.platform === "darwin";
    const keyCode = modifierKeyCodeFor(shortcut);
    if (!isMac || keyCode === undefined) {
      return {
        registered: false,
        shortcut,
        errorCode: "unsupported_platform",
        error: `${formatAcceleratorLabel(shortcut, isMac)} on its own only works as a hotkey on macOS. Pick a key combination like Alt+Space instead.`,
      };
    }
    const result = await this.modifierMonitor.start(keyCode, (action) => {
      void this.triggerToggle(action);
    });
    if (generation !== this.shortcutGeneration) {
      return { registered: false, shortcut, errorCode: "superseded", error: "Hotkey changed while registering." };
    }
    return result.ok ? { registered: true, shortcut } : { registered: false, shortcut, error: result.error, errorCode: result.code };
  }

  private unregisterShortcut(): void {
    this.modifierMonitor.stop();
    if (this.shortcut) {
      try { globalShortcut.unregister(this.shortcut); } catch { /* ignore */ }
      this.shortcut = undefined;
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

  private async triggerToggle(action: ModifierHotkeyAction = "toggle"): Promise<void> {
    if (this.disposed || this.win.isDestroyed()) return;
    const helmFocused = this.win.isFocused();
    // Stopping needs no target app; skip the osascript round-trip so push-to-talk release is instant.
    const appName = helmFocused ? "Helm" : action === "stop" ? undefined : await detectFrontmostAppName();
    if (!this.win.isDestroyed()) {
      this.win.webContents.send(EVENTS.dictationToggle, { appName, helmFocused, action });
    }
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
      movable: false,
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
    hud.setIgnoreMouseEvents(true);
    try { hud.setAlwaysOnTop(true, "screen-saver"); } catch { /* linux/win fallback */ }
    if (process.platform === "darwin") {
      // CRITICAL: `skipTransformProcessType: true` prevents Electron from switching Helm's entire macOS
      // activationPolicy from Regular -> Accessory (which hides Helm from the Dock and Cmd+Tab!).
      try { hud.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch { /* ignore */ }
    }
    void hud.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(HUD_HTML)}`);
    this.hud = hud;
    return hud;
  }

  private positionHud(hud: BrowserWindow): void {
    try {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const { x, y, width, height } = display.workArea;
      const [w = 360, h = 56] = hud.getSize();
      hud.setPosition(Math.round(x + (width - w) / 2), Math.round(y + height - h - 22), false);
    } catch { /* ignore */ }
  }

  updateHud(state: DesktopDictationHudState): void {
    if (this.disposed) return;
    clearTimeout(this.hideTimer);
    this.setCancelShortcut(state.phase === "listening");

    if (state.phase === "idle") {
      if (this.hud && !this.hud.isDestroyed()) this.hud.hide();
      return;
    }

    const hud = this.ensureHud();
    if (!hud.isVisible()) {
      this.positionHud(hud);
      hud.showInactive();
    }
    const payload = JSON.stringify(state);
    if (!hud.webContents.isDestroyed()) {
      void hud.webContents.executeJavaScript(`window.__helmHudUpdate && window.__helmHudUpdate(${payload})`).catch(() => {});
    }
    if (state.phase === "done" || state.phase === "error") {
      this.hideTimer = setTimeout(() => {
        if (this.hud && !this.hud.isDestroyed()) this.hud.hide();
      }, state.phase === "error" ? 3200 : 1400);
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

    return pasted ? { mode: "pasted" } : { mode: "copied", ...(needsAccessibility && { needsAccessibility: true }) };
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
    this.modifierMonitor.dispose();
    this.setCancelShortcut(false);
    if (this.hud && !this.hud.isDestroyed()) {
      try { this.hud.destroy(); } catch { /* ignore */ }
    }
    this.hud = undefined;
  }
}
