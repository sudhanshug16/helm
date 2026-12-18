/**
 * Live floating webcam bubble shown on screen while a Clip records (Loom-style "facepile").
 *
 * Frames come from the recorder's already-open camera stream (`clip-recorder.ts` pushes small
 * JPEG frames over IPC) instead of a second `getUserMedia` here: no second camera lock (V4L2 /
 * other apps), no extra permission prompt, and the bubble always shows the exact selected camera.
 *
 * No double bubble in the saved video:
 *  - `setContentProtection(true)` keeps the window out of OS screen capture on macOS / Windows;
 *  - the window is also sized slightly *inside* the recorder's composited circle (shared
 *    `clip-bubble-geometry.ts`), so where protection is unsupported (Linux) or ignored, the
 *    composite paints over the captured window — the video still shows exactly one bubble.
 *
 * `screen-cam`: visible for the whole session (countdown → stop). `camera`: the camera *is* the
 * recording, so the bubble only appears while Helm's window is unfocused / minimized / hidden.
 */
import { floatingBubbleBounds, type CameraBubbleCorner, type Rect } from "../src/lib/clip-bubble-geometry";
import { preventPanelActivation } from "./mac-panel";

export type CameraBubbleMode = "screen-cam" | "camera";

export interface CameraBubbleShowInput {
  mode: CameraBubbleMode;
  corner: CameraBubbleCorner;
  /** `display_id` of the recorded screen source (when recording a whole screen). */
  displayId?: string;
  sourceKind?: "screen" | "window";
}

export interface CameraBubbleShowResult {
  ok: boolean;
  /** Whether the OS excludes the bubble window from screen capture (macOS / Windows). */
  contentProtected: boolean;
  /** Whether the bubble is on screen right now (camera mode hides it while Helm is focused). */
  visible: boolean;
  bounds?: Rect;
}

export interface BubbleWindowLike {
  isDestroyed(): boolean;
  /** macOS: the content `NSView*` (`BrowserWindow#getNativeWindowHandle`), for `preventPanelActivation`. */
  getNativeWindowHandle?(): Buffer;
  isVisible(): boolean;
  setBounds(bounds: Rect, animate?: boolean): void;
  setContentProtection(enable: boolean): void;
  setAlwaysOnTop(flag: boolean, level?: "normal" | "floating" | "torn-off-menu" | "modal-panel" | "main-menu" | "status" | "pop-up-menu" | "screen-saver"): void;
  setVisibleOnAllWorkspaces(visible: boolean, options?: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean }): void;
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void;
  showInactive(): void;
  hide(): void;
  destroy(): void;
  loadURL(url: string): Promise<void>;
  webContents: {
    executeJavaScript(code: string): Promise<unknown>;
    once(event: "did-finish-load", listener: () => void): unknown;
  };
}

type MainWindowEvent = "focus" | "blur" | "minimize" | "restore" | "show" | "hide";

export interface MainWindowLike {
  isDestroyed(): boolean;
  isFocused(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  on(event: MainWindowEvent, listener: () => void): unknown;
  removeListener(event: MainWindowEvent, listener: () => void): unknown;
}

export interface DisplayLike {
  id: number;
  bounds: Rect;
  workArea: Rect;
}

export interface CameraBubbleDeps {
  createWindow(): BubbleWindowLike;
  screen: {
    getAllDisplays(): DisplayLike[];
    getDisplayNearestPoint(point: { x: number; y: number }): DisplayLike;
    getCursorScreenPoint(): { x: number; y: number };
  };
  getMainWindow(): MainWindowLike | undefined;
  platform: string;
  appRoot?: string;
  /** Destroy the hidden bubble window after this many idle ms (0 disables; default 15s). */
  idleDestroyMs?: number;
}

const DEFAULT_BUBBLE_IDLE_DESTROY_MS = 15_000;

/** Largest frame accepted from the renderer (240×240 JPEGs are ~10–20 KB). */
const MAX_FRAME_BYTES = 512 * 1024;
const MAIN_WINDOW_EVENTS: MainWindowEvent[] = ["focus", "blur", "minimize", "restore", "show", "hide"];
const CORNERS: readonly CameraBubbleCorner[] = ["bottom-left", "bottom-right", "top-left", "top-right"];

export const contentProtectionSupported = (platform: string): boolean => platform === "darwin" || platform === "win32";

export const CAMERA_BUBBLE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden; user-select: none; }
  #b { position: relative; width: 100%; height: 100%; border-radius: 50%; overflow: hidden; background: #111318; }
  #f { width: 100%; height: 100%; object-fit: cover; transform: scaleX(-1); display: block; opacity: 0; transition: opacity 120ms ease-out; }
  #f.live { opacity: 1; }
  #ring { position: absolute; inset: 0; border-radius: 50%; box-shadow: inset 0 0 0 3px rgba(255,255,255,0.92), inset 0 0 0 4px rgba(0,0,0,0.18); pointer-events: none; }
  #wait { position: absolute; left: 50%; top: 50%; width: 10px; height: 10px; margin: -5px 0 0 -5px; border-radius: 50%; background: rgba(255,255,255,0.5); animation: p 1.1s ease-in-out infinite; }
  #f.live + #wait { display: none; }
  @keyframes p { 0%, 100% { opacity: 0.25; } 50% { opacity: 0.8; } }
</style>
</head>
<body>
  <div id="b"><img id="f" alt="" /><div id="wait"></div><div id="ring"></div></div>
  <script>
    const img = document.getElementById("f");
    window.__helmBubbleFrame = (src) => { img.src = src; img.classList.add("live"); };
    window.__helmBubbleReset = () => { img.classList.remove("live"); img.removeAttribute("src"); };
  </script>
</body>
</html>`;

export class ClipCameraBubble {
  private win?: BubbleWindowLike;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private ready = false;
  private active?: CameraBubbleShowInput;
  private frameInFlight = false;
  private attachedMain?: MainWindowLike;
  private readonly onMainChange = () => this.refreshVisibility();

  constructor(private readonly deps: CameraBubbleDeps) {}

  get isActive(): boolean {
    return this.active !== undefined;
  }

  get isVisible(): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  private ensureWindow(): BubbleWindowLike {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.ready = false;
    const win = this.deps.createWindow();
    // Before the first `showInactive()`: on macOS 26+ an Electron 45 panel activates Helm when clicked
    // unless the window prevents activation natively (`mac-panel.ts`, electron/electron#53889).
    if (this.deps.platform === "darwin") preventPanelActivation(win, { appRoot: this.deps.appRoot, platform: "darwin" });
    // Keep the live preview out of the recording where the OS supports it (macOS NSWindowSharingNone,
    // Windows WDA_EXCLUDEFROMCAPTURE); elsewhere the composite covers it (see FLOATING_BUBBLE_INSET).
    try { win.setContentProtection(true); } catch { /* unsupported */ }
    try {
      win.setAlwaysOnTop(true, "screen-saver");
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    } catch { /* unsupported */ }
    // Click-through: the bubble must never steal clicks from what is being recorded.
    try { win.setIgnoreMouseEvents(true, { forward: true }); } catch { /* unsupported */ }
    win.webContents.once("did-finish-load", () => { this.ready = true; });
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(CAMERA_BUBBLE_HTML)}`).catch(() => {});
    this.win = win;
    return win;
  }

  private resolveArea(input: CameraBubbleShowInput): Rect {
    const { screen } = this.deps;
    if (input.sourceKind === "screen" && input.displayId) {
      const match = screen.getAllDisplays().find((d) => String(d.id) === String(input.displayId));
      // Whole-screen capture: position against the full display bounds, exactly like the recorded frame.
      if (match) return match.bounds;
    }
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    return input.sourceKind === "screen" ? display.bounds : display.workArea;
  }

  /** Show (or move) the bubble for a recording session. Safe to call again with new options. */
  show(raw: CameraBubbleShowInput): CameraBubbleShowResult {
    const contentProtected = contentProtectionSupported(this.deps.platform);
    if (!raw || (raw.mode !== "screen-cam" && raw.mode !== "camera")) {
      return { ok: false, contentProtected, visible: false };
    }
    const input: CameraBubbleShowInput = {
      mode: raw.mode,
      corner: CORNERS.includes(raw.corner) ? raw.corner : "bottom-left",
      ...(typeof raw.displayId === "string" && raw.displayId ? { displayId: raw.displayId } : {}),
      ...(raw.sourceKind === "screen" || raw.sourceKind === "window" ? { sourceKind: raw.sourceKind } : {}),
    };
    const win = this.ensureWindow();
    const bounds = floatingBubbleBounds(this.resolveArea(input), input.corner);
    win.setBounds(bounds, false);
    this.active = input;
    this.attachMainWindow(input.mode === "camera" ? this.deps.getMainWindow() : undefined);
    this.refreshVisibility();
    return { ok: true, contentProtected, visible: this.isVisible, bounds };
  }

  private attachMainWindow(main: MainWindowLike | undefined): void {
    if (this.attachedMain === main) return;
    this.detachMainWindow();
    if (!main || main.isDestroyed()) return;
    for (const event of MAIN_WINDOW_EVENTS) main.on(event, this.onMainChange);
    this.attachedMain = main;
  }

  private detachMainWindow(): void {
    const main = this.attachedMain;
    this.attachedMain = undefined;
    if (!main || main.isDestroyed()) return;
    for (const event of MAIN_WINDOW_EVENTS) main.removeListener(event, this.onMainChange);
  }

  /** Whether the bubble should be on screen for the current session. */
  private shouldBeVisible(): boolean {
    if (!this.active) return false;
    if (this.active.mode === "screen-cam") return true;
    const main = this.attachedMain;
    if (!main || main.isDestroyed()) return true;
    // Camera-only: Helm's own preview is visible while focused; float the bubble once the user leaves Helm.
    return !(main.isFocused() && main.isVisible() && !main.isMinimized());
  }

  private refreshVisibility(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    if (this.shouldBeVisible()) {
      if (!win.isVisible()) win.showInactive();
    } else if (win.isVisible()) {
      win.hide();
    }
  }

  /** One JPEG preview frame from the recorder. Dropped while hidden, loading, or the previous frame is still painting. */
  pushFrame(frame: unknown): boolean {
    const win = this.win;
    if (!this.active || !win || win.isDestroyed() || !this.ready || this.frameInFlight || !win.isVisible()) return false;
    const bytes = frame instanceof Uint8Array ? frame : frame instanceof ArrayBuffer ? new Uint8Array(frame) : undefined;
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_FRAME_BYTES) return false;
    // JPEG SOI marker; anything else is not a frame we produced.
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
    const dataUrl = `data:image/jpeg;base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")}`;
    this.frameInFlight = true;
    void win.webContents
      .executeJavaScript(`window.__helmBubbleFrame && window.__helmBubbleFrame(${JSON.stringify(dataUrl)})`)
      .catch(() => {})
      .finally(() => { this.frameInFlight = false; });
    return true;
  }

  /** End of session (stop / cancel / error): hide and forget the session; destroys the window once idle. */
  hide(): void {
    this.active = undefined;
    this.detachMainWindow();
    this.frameInFlight = false;
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    if (win.isVisible()) win.hide();
    if (this.ready) void win.webContents.executeJavaScript("window.__helmBubbleReset && window.__helmBubbleReset()").catch(() => {});
    const delay = this.deps.idleDestroyMs ?? DEFAULT_BUBBLE_IDLE_DESTROY_MS;
    if (delay > 0) {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined;
        if (this.active) return;
        const target = this.win;
        this.win = undefined;
        this.ready = false;
        if (target && !target.isDestroyed()) {
          try { target.destroy(); } catch { /* ignore */ }
        }
      }, delay);
      this.idleTimer.unref?.();
    }
  }

  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.hide();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = undefined;
    this.ready = false;
  }
}
