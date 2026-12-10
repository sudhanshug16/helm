/**
 * Per-Web-App OS status bar / system tray icons (`Electron.Tray`).
 *
 * Cross-platform design:
 * - macOS: native menu bar icon (2x Retina) + `tray.setTitle("3" | "99+" | "•")`; left-click opens the app,
 *   right-click pops the context menu.
 * - Windows: tray icon with a crisp badge dot composited onto the bitmap + exact count in tooltip; left-click
 *   opens the app, right-click pops the context menu.
 * - Linux: StatusNotifierItem / AppIndicator menu (`setContextMenu`) with "Open <App>" at the top + badge-composited
 *   icon + exact count in tooltip.
 */
import { Menu, Tray, nativeImage, type NativeImage } from "electron";
import type { WebApp } from "@helm/protocol";
import { formatBadgeCount, type WebAppBadge } from "../src/lib/web-app-routing";

export interface TrayManagerHost {
  focusApp(appId: string): void;
  popOutApp(appId: string): void;
  dockApp(appId: string): void;
  reloadApp(appId: string): void;
  disableTray(appId: string): void;
  isPoppedOut(appId: string): boolean;
  /** Optional session-aware fetch (carries Web App cookies so authenticated favicons load). */
  fetchUrl?: (url: string, signal: AbortSignal) => Promise<Response>;
}

interface TrayEntry {
  tray: Tray;
  app: WebApp;
  faviconUrl?: string;
  baseImage?: NativeImage;
  badge: WebAppBadge;
}

/** Tiny 5x7 uppercase bitmap font for clean fallback monogram icons (A-Z, 0-9). */
const GLYPHS: Record<string, readonly string[]> = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "0": ["01110", "10011", "10101", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
};

function setBgraPixel(buf: Buffer, size: number, x: number, y: number, r: number, g: number, b: number, a: number): void {
  if (x < 0 || y < 0 || x >= size || y >= size) return;
  const idx = (y * size + x) * 4;
  // Electron's nativeImage.createFromBitmap expects BGRA byte order.
  buf[idx] = b;
  buf[idx + 1] = g;
  buf[idx + 2] = r;
  buf[idx + 3] = a;
}

/** Generate a crisp 36x36 (@2x 18pt) rounded-square monogram icon in BGRA bitmap format. */
function makeMonogramBitmap(label: string, size: number): Buffer {
  const buf = Buffer.alloc(size * size * 4);
  const pad = Math.max(2, Math.round(size * 0.08));
  const radius = Math.max(4, Math.round(size * 0.22));
  const min = pad;
  const max = size - 1 - pad;

  for (let y = min; y <= max; y++) {
    for (let x = min; x <= max; x++) {
      const dx = x < min + radius ? (min + radius) - x : x > max - radius ? x - (max - radius) : 0;
      const dy = y < min + radius ? (min + radius) - y : y > max - radius ? y - (max - radius) : 0;
      if (dx * dx + dy * dy <= radius * radius) {
        setBgraPixel(buf, size, x, y, 42, 46, 56, 255);
      }
    }
  }

  const ch = (label.trim().charAt(0) || "H").toUpperCase();
  const glyph = GLYPHS[ch] ?? GLYPHS.H!;
  const scale = Math.max(2, Math.floor(size / 14));
  const gw = 5 * scale;
  const gh = 7 * scale;
  const ox = Math.floor((size - gw) / 2);
  const oy = Math.floor((size - gh) / 2);
  for (let row = 0; row < glyph.length; row++) {
    const line = glyph[row]!;
    for (let col = 0; col < line.length; col++) {
      if (line[col] !== "1") continue;
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          setBgraPixel(buf, size, ox + col * scale + sx, oy + row * scale + sy, 245, 247, 250, 255);
        }
      }
    }
  }
  return buf;
}

/** Composite a crisp unread badge dot onto the top-right corner of a BGRA bitmap (used on Windows/Linux). */
function paintUnreadDot(buf: Buffer, size: number, urgent: boolean): void {
  const radius = Math.max(4, Math.round(size * 0.2));
  const cx = size - radius - 1;
  const cy = radius + 1;
  const outer = radius + 1.5;
  const [r, g, b] = urgent ? [239, 68, 68] : [59, 130, 246];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= radius) {
        setBgraPixel(buf, size, x, y, r, g, b, 255);
      } else if (dist <= outer) {
        setBgraPixel(buf, size, x, y, 18, 20, 24, 240);
      }
    }
  }
}

export class TrayManager {
  private readonly entries = new Map<string, TrayEntry>();
  private readonly faviconCache = new Map<string, NativeImage>();
  private readonly pendingFetches = new Set<string>();
  private readonly badges = new Map<string, WebAppBadge>();
  private readonly favicons = new Map<string, string>();
  private disposed = false;

  constructor(private readonly host: TrayManagerHost) {}

  /** Reconcile active OS tray icons against the user's configured Web Apps. */
  syncApps(apps: readonly WebApp[]): void {
    if (this.disposed) return;
    const wanted = new Map<string, WebApp>();
    for (const app of apps) {
      if (app.showInTray) wanted.set(app.id, app);
    }

    // Remove tray icons for deleted or tray-disabled Web Apps.
    for (const [appId, entry] of this.entries) {
      if (!wanted.has(appId)) {
        try { entry.tray.destroy(); } catch { /* ignore */ }
        this.entries.delete(appId);
      }
    }

    // Create or update tray icons for every enabled Web App.
    for (const [appId, app] of wanted) {
      let entry = this.entries.get(appId);
      const badge = this.badges.get(appId) ?? { count: 0, hasDot: false };
      if (!entry) {
        const icon = this.renderIcon(app, undefined, badge);
        const tray = new Tray(icon);
        entry = { tray, app, badge };
        this.entries.set(appId, entry);
        this.wireTray(entry);
      } else {
        entry.app = app;
        entry.badge = badge;
      }

      const iconUrl = this.favicons.get(appId) ?? (app.icon && /^https?:\/\//i.test(app.icon) ? app.icon : undefined);
      if (iconUrl && iconUrl !== entry.faviconUrl) {
        entry.faviconUrl = iconUrl;
        void this.loadFavicon(appId, iconUrl);
      }
      this.refreshTray(entry);
    }
  }

  /** Update a Web App's live favicon (from Electron's `page-favicon-updated`). */
  setFavicon(appId: string, favIconUrl: string | undefined): void {
    if (this.disposed || !favIconUrl || !/^(https?:\/\/|data:image\/)/i.test(favIconUrl)) return;
    if (this.favicons.get(appId) === favIconUrl) return;
    this.favicons.set(appId, favIconUrl);
    const entry = this.entries.get(appId);
    if (!entry) return;
    entry.faviconUrl = favIconUrl;
    void this.loadFavicon(appId, favIconUrl);
  }

  /** Update a Web App's live unread count / dot badge. */
  setBadge(appId: string, badge: WebAppBadge): void {
    if (this.disposed) return;
    const prev = this.badges.get(appId);
    if (prev && prev.count === badge.count && prev.hasDot === badge.hasDot) return;
    this.badges.set(appId, badge);
    const entry = this.entries.get(appId);
    if (!entry) return;
    entry.badge = badge;
    this.refreshTray(entry);
  }

  /** Refresh tray menus when a Web App is popped out or docked back. */
  refreshAppMenu(appId: string): void {
    if (this.disposed) return;
    const entry = this.entries.get(appId);
    if (entry) this.refreshTray(entry);
  }

  private wireTray(entry: TrayEntry): void {
    const appId = entry.app.id;
    entry.tray.on("click", () => {
      if (this.disposed) return;
      this.host.focusApp(appId);
    });
    if (process.platform !== "linux") {
      entry.tray.on("right-click", () => {
        if (this.disposed) return;
        const latest = this.entries.get(appId);
        if (latest) latest.tray.popUpContextMenu(this.buildMenu(latest));
      });
    }
  }

  private buildMenu(entry: TrayEntry): Menu {
    const { app, badge } = entry;
    const label = formatBadgeCount(badge.count, badge.hasDot);
    const poppedOut = this.host.isPoppedOut(app.id);
    return Menu.buildFromTemplate([
      {
        label: `Open ${app.name}${label && label !== "•" ? ` (${label})` : ""}`,
        click: () => this.host.focusApp(app.id),
      },
      {
        label: poppedOut ? "Dock back into Helm" : "Pop out into window",
        click: () => (poppedOut ? this.host.dockApp(app.id) : this.host.popOutApp(app.id)),
      },
      {
        label: "Reload",
        click: () => this.host.reloadApp(app.id),
      },
      { type: "separator" },
      {
        label: "Hide from status bar",
        click: () => {
          this.removeEntry(app.id);
          this.host.disableTray(app.id);
        },
      },
    ]);
  }

  private removeEntry(appId: string): void {
    const entry = this.entries.get(appId);
    if (!entry) return;
    try { entry.tray.destroy(); } catch { /* ignore */ }
    this.entries.delete(appId);
  }

  private refreshTray(entry: TrayEntry): void {
    if (this.disposed || entry.tray.isDestroyed()) return;
    const { app, badge } = entry;
    const badgeLabel = formatBadgeCount(badge.count, badge.hasDot);
    const icon = this.renderIcon(app, entry.baseImage, badge);
    entry.tray.setImage(icon);

    const tooltip = badge.count > 0
      ? `${app.name} — ${badge.count} unread`
      : badge.hasDot
        ? `${app.name} — unread activity`
        : app.name;
    entry.tray.setToolTip(tooltip);

    if (process.platform === "darwin") {
      entry.tray.setTitle(badgeLabel ? ` ${badgeLabel}` : "", { fontType: "monospacedDigit" });
    } else if (process.platform === "linux") {
      entry.tray.setContextMenu(this.buildMenu(entry));
    }
  }

  private renderIcon(app: WebApp, baseImage: NativeImage | undefined, badge: WebAppBadge): NativeImage {
    const isMac = process.platform === "darwin";
    const px = isMac ? 36 : 32; // 18pt @2x on macOS, 32px on Windows/Linux
    const scaleFactor = isMac ? 2 : 1;

    let bitmap: Buffer;
    if (baseImage && !baseImage.isEmpty()) {
      const resized = baseImage.resize({ width: px, height: px, quality: "best" });
      bitmap = Buffer.from(resized.toBitmap());
    } else {
      bitmap = makeMonogramBitmap(app.name, px);
    }

    // Paint an unmistakable unread dot directly onto the icon whenever the app has unread alerts.
    if ((badge.count > 0 || badge.hasDot) && bitmap.length === px * px * 4) {
      paintUnreadDot(bitmap, px, badge.count > 0);
    }

    return nativeImage.createFromBitmap(bitmap, { width: px, height: px, scaleFactor });
  }

  private async loadFavicon(appId: string, url: string): Promise<void> {
    const cached = this.faviconCache.get(url);
    if (cached) {
      const entry = this.entries.get(appId);
      if (entry && entry.faviconUrl === url) {
        entry.baseImage = cached;
        this.refreshTray(entry);
      }
      return;
    }
    if (this.pendingFetches.has(url)) return;
    this.pendingFetches.add(url);
    try {
      if (/^data:image\//i.test(url)) {
        const img = nativeImage.createFromDataURL(url);
        if (!img.isEmpty()) {
          this.faviconCache.set(url, img);
          for (const entry of this.entries.values()) {
            if (entry.faviconUrl === url) {
              entry.baseImage = img;
              this.refreshTray(entry);
            }
          }
        }
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        const res = await (this.host.fetchUrl ? this.host.fetchUrl(url, controller.signal) : fetch(url, { signal: controller.signal }));
        if (!res.ok) return;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength === 0 || buf.byteLength > 2 * 1024 * 1024) return;
        const img = nativeImage.createFromBuffer(buf);
        if (img.isEmpty()) return;
        this.faviconCache.set(url, img);
        if (this.disposed) return;
        for (const entry of this.entries.values()) {
          if (entry.faviconUrl === url) {
            entry.baseImage = img;
            this.refreshTray(entry);
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      /* keep monogram fallback */
    } finally {
      this.pendingFetches.delete(url);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) {
      try { entry.tray.destroy(); } catch { /* ignore */ }
    }
    this.entries.clear();
  }
}
