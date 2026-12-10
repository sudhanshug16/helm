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

export interface BannerNotificationOptions {
  title: string;
  subtitle?: string;
  body?: string;
  silent?: boolean;
  durationMs?: number;
  onClick?: () => void;
}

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

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildBannerHtml(id: string, opts: BannerNotificationOptions): string {
  const title = escapeHtml((opts.title || "Helm").slice(0, 120));
  const subtitle = opts.subtitle ? escapeHtml(opts.subtitle.slice(0, 100)) : "";
  const body = escapeHtml((opts.body || "").slice(0, 220));
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; user-select: none; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    display: flex; align-items: flex-start; gap: 10px;
    width: 100%; height: 100%; padding: 11px 12px;
    border-radius: 14px;
    background: rgba(20, 23, 31, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45), 0 1px 0 rgba(255, 255, 255, 0.08) inset;
    color: #f3f4f6;
    cursor: pointer;
    position: relative;
  }
  .card:hover { background: rgba(27, 31, 42, 0.96); border-color: rgba(255, 255, 255, 0.22); }
  .badge {
    width: 30px; height: 30px; border-radius: 8px; flex-shrink: 0; margin-top: 1px;
    background: linear-gradient(135deg, #38bdf8, #2563eb);
    display: flex; align-items: center; justify-content: center;
    font-size: 13px; font-weight: 700; color: #0b0c10; letter-spacing: -0.02em;
  }
  .content { min-width: 0; flex: 1; padding-right: 18px; }
  .head { display: flex; align-items: baseline; gap: 6px; }
  .title { font-size: 13px; font-weight: 600; color: #f9fafb; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .sub { font-size: 11px; color: #9ca3af; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .body {
    margin-top: 3px; font-size: 12px; line-height: 1.35; color: #d1d5db;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  }
  .close {
    position: absolute; top: 7px; right: 7px;
    width: 20px; height: 20px; border: 0; border-radius: 999px;
    background: transparent; color: rgba(243, 244, 246, 0.55);
    font-size: 14px; line-height: 1; cursor: pointer;
    display: flex; align-items: center; justify-content: center;
  }
  .close:hover { background: rgba(255, 255, 255, 0.12); color: #fff; }
</style>
</head>
<body>
  <div class="card" id="card">
    <div class="badge">H</div>
    <div class="content">
      <div class="head">
        <div class="title">${title}</div>
        ${subtitle ? `<div class="sub">${subtitle}</div>` : ""}
      </div>
      ${body ? `<div class="body">${body}</div>` : ""}
    </div>
    <button class="close" id="close" type="button" aria-label="Dismiss">&times;</button>
  </div>
  <script>
    document.getElementById("close").addEventListener("click", function(ev) {
      ev.stopPropagation();
      window.location.href = "helm-banner://dismiss/${id}";
    });
    document.getElementById("card").addEventListener("click", function() {
      window.location.href = "helm-banner://click/${id}";
    });
  </script>
</body>
</html>`;
}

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
