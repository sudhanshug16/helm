/**
 * Floating native-style top-right desktop notification banners for Helm Desktop.
 *
 * Used automatically when the OS notification center rejects or drops a notification
 * (notably on unsigned / ad-hoc-signed macOS builds under Electron 42+, where Apple's
 * `UNUserNotificationCenter` silently fails with `UNErrorDomain error 1` and never
 * registers the app in System Settings → Notifications).
 *
 * Non-focus-stealing (`type: "panel"`, `focusable: false`, `showInactive()`,
 * `skipTransformProcessType: true` so macOS Dock / Cmd+Tab are never disrupted),
 * clickable on first click (`acceptFirstMouse: true`), with subtle native sound.
 */
import { execFile } from "node:child_process";
import { BrowserWindow, screen } from "electron";
import { preventPanelActivation } from "./mac-panel";
import { buildBannerHtml, type BannerNotificationOptions } from "./notification-banner-html";

export type { BannerNotificationOptions } from "./notification-banner-html";

interface ActiveBanner {
  id: string;
  win: BrowserWindow;
  timer: ReturnType<typeof setTimeout>;
  onClick?: () => void;
}

const BANNER_WIDTH = 348;
const BANNER_HEIGHT = 84;
const BANNER_GAP = 10;
const EDGE_MARGIN = 14;
const MAX_VISIBLE_BANNERS = 4;
const DEFAULT_DURATION_MS = 6_000;

function playNotificationSound(): void {
  if (process.platform === "darwin") {
    try {
      execFile("afplay", ["/System/Library/Sounds/Pop.aiff"], { timeout: 2500 }, () => {});
    } catch { /* ignore */ }
  }
}

export class NotificationBannerManager {
  private readonly active: ActiveBanner[] = [];
  private seq = 0;
  private disposed = false;

  constructor(private readonly appRoot?: string) {}

  show(opts: BannerNotificationOptions): void {
    if (this.disposed) return;

    // Keep the stack tidy by dismissing the oldest banner when full.
    while (this.active.length >= MAX_VISIBLE_BANNERS) {
      const oldest = this.active[0];
      if (oldest) this.dismiss(oldest.id);
      else break;
    }

    const id = `b_${++this.seq}_${Date.now().toString(36)}`;
    const pos = this.positionForIndex(this.active.length);

    const win = new BrowserWindow({
      width: BANNER_WIDTH,
      height: BANNER_HEIGHT,
      x: pos.x,
      y: pos.y,
      ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      closable: false,
      focusable: false,
      acceptFirstMouse: true,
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

    // Before `showInactive()`: clicking an Electron 45 panel activates Helm on macOS 26+ otherwise (`mac-panel.ts`).
    preventPanelActivation(win, { appRoot: this.appRoot });
    try { win.setAlwaysOnTop(true, "screen-saver"); } catch { /* linux/win fallback */ }
    if (process.platform === "darwin") {
      // CRITICAL: `skipTransformProcessType: true` prevents Electron from hiding Helm from Dock / Cmd+Tab.
      try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch { /* ignore */ }
    }

    win.webContents.on("will-navigate", (event, url) => {
      event.preventDefault();
      if (url === `helm-banner://click/${id}`) {
        const cb = opts.onClick;
        this.dismiss(id);
        try { cb?.(); } catch { /* ignore */ }
      } else if (url === `helm-banner://dismiss/${id}`) {
        this.dismiss(id);
      }
    });

    const timer = setTimeout(() => this.dismiss(id), opts.durationMs ?? DEFAULT_DURATION_MS);
    this.active.push({ id, win, timer, onClick: opts.onClick });

    win.once("ready-to-show", () => {
      if (this.disposed || win.isDestroyed()) return;
      win.showInactive();
      if (!opts.silent) playNotificationSound();
    });

    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildBannerHtml(id, opts))}`).catch(() => {
      this.dismiss(id);
    });
  }

  private positionForIndex(index: number): { x: number; y: number } {
    try {
      const display = screen.getPrimaryDisplay();
      const { x, y, width } = display.workArea;
      return {
        x: Math.round(x + width - BANNER_WIDTH - EDGE_MARGIN),
        y: Math.round(y + EDGE_MARGIN + index * (BANNER_HEIGHT + BANNER_GAP)),
      };
    } catch {
      return { x: 20, y: 20 + index * (BANNER_HEIGHT + BANNER_GAP) };
    }
  }

  private reflow(): void {
    for (let i = 0; i < this.active.length; i++) {
      const item = this.active[i]!;
      if (item.win.isDestroyed()) continue;
      const pos = this.positionForIndex(i);
      try { item.win.setPosition(pos.x, pos.y, false); } catch { /* ignore */ }
    }
  }

  dismiss(id: string): void {
    const idx = this.active.findIndex((item) => item.id === id);
    if (idx < 0) return;
    const [removed] = this.active.splice(idx, 1);
    if (!removed) return;
    clearTimeout(removed.timer);
    if (!removed.win.isDestroyed()) {
      try { removed.win.destroy(); } catch { /* ignore */ }
    }
    this.reflow();
  }

  dispose(): void {
    this.disposed = true;
    while (this.active.length > 0) {
      const item = this.active.pop()!;
      clearTimeout(item.timer);
      if (!item.win.isDestroyed()) {
        try { item.win.destroy(); } catch { /* ignore */ }
      }
    }
  }
}
