/**
 * Per-Web-App OS Dock / Taskbar icons (bottom bar).
 *
 * Cross-platform architecture:
 * - macOS (bottom Dock): materializes a lightweight `.app` bundle per enabled Web App wrapping our
 *   tiny native AppKit helper (`helm-dock-shim`, ~5 MB RAM). Gives each Web App its own real Dock icon
 *   with live native red `dockTile.badgeLabel` (`3`, `99+`, `•`), left-click to focus in Helm (or pop-out),
 *   and right-click Dock menu (`Open in Helm`, `Pop out window`, `Reload`, `Hide from Dock`).
 * - Windows (bottom Taskbar): lightweight minimized companion `BrowserWindow` with its own distinct
 *   `AppUserModelID` (`setAppDetails`) + native `setOverlayIcon` badge; clicking it focuses the app in Helm.
 *   Pop-out windows inherit the same `AppUserModelID` and overlay badge seamlessly.
 * - Linux (bottom Dock / Taskbar): lightweight minimized companion `BrowserWindow` with app favicon +
 *   composited badge dot & live title count; clicking it focuses the app in Helm.
 */
import { BrowserWindow, app as electronApp, nativeImage, type NativeImage } from "electron";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WebApp } from "@helm/protocol";
import { formatBadgeCount, type WebAppBadge } from "../src/lib/web-app-routing";

export interface DockManagerHost {
  focusApp(appId: string): void;
  popOutApp(appId: string): void;
  dockApp(appId: string): void;
  reloadApp(appId: string): void;
  disableDock(appId: string): void;
  isPoppedOut(appId: string): boolean;
}

interface MacDockEntry {
  kind: "mac";
  app: WebApp;
  child: ChildProcessByStdio<Writable, Readable, null>;
  bundleDir: string;
  iconPath: string;
  faviconUrl?: string;
  badge: WebAppBadge;
  stdoutBuf: string;
  stopping: boolean;
}

interface WindowDockEntry {
  kind: "window";
  app: WebApp;
  anchor?: BrowserWindow;
  popout?: BrowserWindow;
  iconPath: string;
  faviconUrl?: string;
  baseImage?: NativeImage;
  badge: WebAppBadge;
  closing: boolean;
}

type DockEntry = MacDockEntry | WindowDockEntry;

/** Tiny 5x7 uppercase bitmap font for crisp fallback monogram icons (A-Z, 0-9). */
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
  buf[idx] = b;
  buf[idx + 1] = g;
  buf[idx + 2] = r;
  buf[idx + 3] = a;
}

function makeMonogramImage(label: string, size = 128): NativeImage {
  const buf = Buffer.alloc(size * size * 4);
  const pad = Math.max(4, Math.round(size * 0.06));
  const radius = Math.max(8, Math.round(size * 0.22));
  const min = pad;
  const max = size - 1 - pad;
  for (let y = min; y <= max; y++) {
    for (let x = min; x <= max; x++) {
      const dx = x < min + radius ? (min + radius) - x : x > max - radius ? x - (max - radius) : 0;
      const dy = y < min + radius ? (min + radius) - y : y > max - radius ? y - (max - radius) : 0;
      if (dx * dx + dy * dy <= radius * radius) setBgraPixel(buf, size, x, y, 42, 46, 56, 255);
    }
  }
  const ch = (label.trim().charAt(0) || "H").toUpperCase();
  const glyph = GLYPHS[ch] ?? GLYPHS.H!;
  const scale = Math.max(2, Math.floor(size / 13));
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
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

/** Crisp 16x16 Windows Taskbar overlay badge (red for numeric counts, blue for unread dot). */
function makeOverlayBadgeImage(urgent: boolean): NativeImage {
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  const [r, g, b] = urgent ? [239, 68, 68] : [59, 130, 246];
  const cx = 7.5;
  const cy = 7.5;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= 6.2) setBgraPixel(buf, size, x, y, r, g, b, 255);
      else if (dist <= 7.4) setBgraPixel(buf, size, x, y, 255, 255, 255, 235);
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

/** Composite a crisp unread dot onto a 64x64 app icon bitmap (for Linux Docks). */
function withUnreadDot(base: NativeImage, urgent: boolean): NativeImage {
  const size = 64;
  const resized = base.resize({ width: size, height: size, quality: "best" });
  const buf = Buffer.from(resized.toBitmap());
  if (buf.length !== size * size * 4) return base;
  const radius = 12;
  const cx = size - radius - 2;
  const cy = radius + 2;
  const [r, g, b] = urgent ? [239, 68, 68] : [59, 130, 246];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= radius) setBgraPixel(buf, size, x, y, r, g, b, 255);
      else if (dist <= radius + 2.5) setBgraPixel(buf, size, x, y, 18, 20, 24, 245);
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function safeBundleId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "webapp";
}

function buildInfoPlist(appName: string, bundleId: string): string {
  const escaped = xmlEscape(appName);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>${escaped}</string>
  <key>CFBundleDisplayName</key>
  <string>${escaped}</string>
  <key>CFBundleIdentifier</key>
  <string>dev.helm.webapp.${bundleId}</string>
  <key>CFBundleExecutable</key>
  <string>helm-dock-shim</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>LSUIElement</key>
  <false/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
}

/** Locate the compiled macOS native AppKit Dock shim binary (`helm-dock-shim`). */
export function findDockShimBinary(appRoot: string): string | undefined {
  if (process.platform !== "darwin") return undefined;
  const candidates = [
    join(process.resourcesPath ?? "", "bin", "helm-dock-shim"),
    join(appRoot, "resources", "bin", "helm-dock-shim"),
  ];
  return candidates.find((p) => p && existsSync(p));
}

export function isWebAppPinnedToDock(app: Pick<WebApp, "showInDock" | "showInTray">): boolean {
  return !!(app.showInDock ?? app.showInTray);
}

export class DockManager {
  private readonly entries = new Map<string, DockEntry>();
  private readonly faviconCache = new Map<string, NativeImage>();
  private readonly pendingFetches = new Set<string>();
  private readonly badges = new Map<string, WebAppBadge>();
  private readonly favicons = new Map<string, string>();
  private readonly popoutWindows = new Map<string, BrowserWindow>();
  private readonly dockDir: string;
  private readonly shimBinary?: string;
  private disposed = false;

  constructor(private readonly host: DockManagerHost, appRoot?: string) {
    this.dockDir = join(electronApp.getPath("userData"), "dock-apps");
    this.shimBinary = appRoot ? findDockShimBinary(appRoot) : undefined;
  }

  /** Reconcile active OS Dock / Taskbar icons against the user's configured Web Apps. */
  syncApps(apps: readonly WebApp[]): void {
    if (this.disposed) return;
    const wanted = new Map<string, WebApp>();
    for (const app of apps) {
      if (isWebAppPinnedToDock(app)) wanted.set(app.id, app);
    }

    for (const [appId] of this.entries) {
      if (!wanted.has(appId)) this.removeEntry(appId);
    }

    for (const [appId, app] of wanted) {
      const existing = this.entries.get(appId);
      const badge = this.badges.get(appId) ?? { count: 0, hasDot: false };
      if (!existing) {
        this.createEntry(app, badge);
      } else {
        existing.app = app;
        existing.badge = badge;
        this.refreshEntry(existing);
      }

      const iconUrl = this.favicons.get(appId) ?? (app.icon && /^https?:\/\//i.test(app.icon) ? app.icon : undefined);
      const entry = this.entries.get(appId);
      if (entry && iconUrl && iconUrl !== entry.faviconUrl) {
        entry.faviconUrl = iconUrl;
        void this.loadFavicon(appId, iconUrl);
      }
    }
  }

  /** Update a Web App's live favicon (from Electron's `page-favicon-updated`). */
  setFavicon(appId: string, favIconUrl: string | undefined): void {
    if (this.disposed || !favIconUrl || !/^https?:\/\//i.test(favIconUrl)) return;
    if (this.favicons.get(appId) === favIconUrl) return;
    this.favicons.set(appId, favIconUrl);
    const entry = this.entries.get(appId);
    if (!entry) return;
    entry.faviconUrl = favIconUrl;
    void this.loadFavicon(appId, favIconUrl);
  }

  /** Update a Web App's live unread count / dot badge in the OS Dock / Taskbar. */
  setBadge(appId: string, badge: WebAppBadge): void {
    if (this.disposed) return;
    const prev = this.badges.get(appId);
    if (prev && prev.count === badge.count && prev.hasDot === badge.hasDot) return;
    this.badges.set(appId, badge);
    const entry = this.entries.get(appId);
    if (entry) {
      entry.badge = badge;
      this.refreshEntry(entry);
    }
    const popout = this.popoutWindows.get(appId);
    if (popout && !popout.isDestroyed()) {
      this.applyBadgeToWindow(popout, entry?.app.name ?? popout.getTitle(), entry?.kind === "window" ? entry.baseImage : undefined, badge);
    }
  }

  /** Notify the Dock icon when a Web App is popped out into (or docked back from) a standalone window. */
  setPopoutWindow(appId: string, popout: BrowserWindow | undefined): void {
    if (this.disposed) return;
    if (popout) {
      this.popoutWindows.set(appId, popout);
      const entry = this.entries.get(appId);
      const badge = this.badges.get(appId) ?? { count: 0, hasDot: false };
      if (process.platform === "win32" && !popout.isDestroyed()) {
        try {
          popout.setAppDetails({
            appId: `dev.helm.webapp.${safeBundleId(appId)}`,
            ...(entry?.iconPath && existsSync(entry.iconPath) ? { appIconPath: entry.iconPath } : {}),
            relaunchDisplayName: entry?.app.name ?? popout.getTitle(),
          });
        } catch { /* ignore */ }
      }
      if (!popout.isDestroyed()) {
        this.applyBadgeToWindow(popout, entry?.app.name ?? popout.getTitle(), entry?.kind === "window" ? entry.baseImage : undefined, badge);
      }
    } else {
      this.popoutWindows.delete(appId);
    }

    const entry = this.entries.get(appId);
    if (!entry) return;
    if (entry.kind === "mac") {
      this.sendMacCommand(entry, { poppedOut: !!popout });
    } else {
      entry.popout = popout;
      if (popout && entry.anchor && !entry.anchor.isDestroyed()) {
        entry.closing = true;
        entry.anchor.destroy();
        entry.anchor = undefined;
        entry.closing = false;
      } else if (!popout && !entry.anchor) {
        this.spawnWindowAnchor(entry);
      }
    }
  }

  private createEntry(app: WebApp, badge: WebAppBadge): void {
    if (process.platform === "darwin") {
      this.createMacEntry(app, badge);
    } else {
      this.createWindowEntry(app, badge);
    }
  }

  private createMacEntry(app: WebApp, badge: WebAppBadge): void {
    if (!this.shimBinary || !existsSync(this.shimBinary)) return;
    const safeId = safeBundleId(app.id);
    const bundleDir = join(this.dockDir, `${safeId}.app`);
    const macOsDir = join(bundleDir, "Contents", "MacOS");
    const resDir = join(bundleDir, "Contents", "Resources");
    const binPath = join(macOsDir, "helm-dock-shim");
    const iconPath = join(resDir, "icon.png");

    try {
      mkdirSync(macOsDir, { recursive: true });
      mkdirSync(resDir, { recursive: true });
      writeFileSync(join(bundleDir, "Contents", "Info.plist"), buildInfoPlist(app.name, safeId), "utf8");
      copyFileSync(this.shimBinary, binPath);
      chmodSync(binPath, 0o755);
      if (!existsSync(iconPath)) {
        writeFileSync(iconPath, makeMonogramImage(app.name, 128).toPNG());
      }
    } catch {
      return;
    }

    const badgeLabel = formatBadgeCount(badge.count, badge.hasDot);
    const child = spawn(
      binPath,
      [
        "--name", app.name,
        "--icon", iconPath,
        "--badge", badgeLabel,
        "--popped-out", this.host.isPoppedOut(app.id) ? "1" : "0",
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );

    const entry: MacDockEntry = {
      kind: "mac",
      app,
      child,
      bundleDir,
      iconPath,
      badge,
      stdoutBuf: "",
      stopping: false,
    };
    this.entries.set(app.id, entry);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.disposed || entry.stopping) return;
      entry.stdoutBuf += chunk;
      let nl = entry.stdoutBuf.indexOf("\n");
      while (nl >= 0) {
        const line = entry.stdoutBuf.slice(0, nl).trim();
        entry.stdoutBuf = entry.stdoutBuf.slice(nl + 1);
        nl = entry.stdoutBuf.indexOf("\n");
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { action?: string };
          if (msg.action === "focus") this.host.focusApp(app.id);
          else if (msg.action === "popout") this.host.popOutApp(app.id);
          else if (msg.action === "dock") this.host.dockApp(app.id);
          else if (msg.action === "reload") this.host.reloadApp(app.id);
          else if (msg.action === "disable") {
            this.removeEntry(app.id);
            this.host.disableDock(app.id);
          }
        } catch { /* ignore malformed lines */ }
      }
    });

    child.on("exit", () => {
      if (this.entries.get(app.id) === entry) {
        this.entries.delete(app.id);
      }
    });
  }

  private sendMacCommand(entry: MacDockEntry, payload: Record<string, unknown>): void {
    if (entry.stopping || entry.child.killed || !entry.child.stdin.writable) return;
    try {
      entry.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch { /* closing */ }
  }

  private createWindowEntry(app: WebApp, badge: WebAppBadge): void {
    const safeId = safeBundleId(app.id);
    const dir = join(this.dockDir, safeId);
    const iconPath = join(dir, "icon.png");
    const monogram = makeMonogramImage(app.name, 64);
    try {
      mkdirSync(dir, { recursive: true });
      if (!existsSync(iconPath)) writeFileSync(iconPath, monogram.toPNG());
    } catch { /* ignore */ }

    const entry: WindowDockEntry = {
      kind: "window",
      app,
      popout: this.popoutWindows.get(app.id),
      iconPath,
      baseImage: monogram,
      badge,
      closing: false,
    };
    this.entries.set(app.id, entry);
    if (!entry.popout) this.spawnWindowAnchor(entry);
  }

  private spawnWindowAnchor(entry: WindowDockEntry): void {
    if (this.disposed || entry.anchor) return;
    const { app, badge } = entry;
    const icon = entry.baseImage ?? makeMonogramImage(app.name, 64);
    const anchor = new BrowserWindow({
      title: app.name,
      icon,
      width: 240,
      height: 120,
      show: false,
      skipTaskbar: false,
      minimizable: true,
      maximizable: false,
      resizable: false,
      autoHideMenuBar: true,
      backgroundColor: "#090a0d",
    });

    if (process.platform === "win32") {
      try {
        anchor.setAppDetails({
          appId: `dev.helm.webapp.${safeBundleId(app.id)}`,
          ...(existsSync(entry.iconPath) ? { appIconPath: entry.iconPath } : {}),
          relaunchDisplayName: app.name,
        });
      } catch { /* ignore */ }
    }

    void anchor.loadURL("about:blank").catch(() => {});
    anchor.once("ready-to-show", () => {
      if (anchor.isDestroyed() || entry.closing) return;
      anchor.minimize();
      anchor.showInactive();
      this.applyBadgeToWindow(anchor, app.name, entry.baseImage, entry.badge);
    });

    let handling = false;
    const jumpToApp = () => {
      if (this.disposed || entry.closing || handling || anchor.isDestroyed()) return;
      handling = true;
      anchor.minimize();
      this.host.focusApp(app.id);
      setTimeout(() => { handling = false; }, 250);
    };
    anchor.on("restore", jumpToApp);
    anchor.on("focus", () => { if (!anchor.isMinimized()) jumpToApp(); });
    anchor.on("closed", () => {
      if (entry.anchor === anchor) entry.anchor = undefined;
    });

    entry.anchor = anchor;
    this.applyBadgeToWindow(anchor, app.name, entry.baseImage, badge);
  }

  private applyBadgeToWindow(win: BrowserWindow, appName: string, baseImage: NativeImage | undefined, badge: WebAppBadge): void {
    if (win.isDestroyed()) return;
    const label = formatBadgeCount(badge.count, badge.hasDot);
    const hasBadge = badge.count > 0 || badge.hasDot;
    const tooltip = badge.count > 0 ? `${appName} — ${badge.count} unread` : badge.hasDot ? `${appName} — unread activity` : appName;

    if (process.platform === "win32") {
      try {
        win.setOverlayIcon(hasBadge ? makeOverlayBadgeImage(badge.count > 0) : null, hasBadge ? tooltip : "");
      } catch { /* ignore */ }
    } else if (process.platform === "linux" && baseImage) {
      try {
        win.setIcon(hasBadge ? withUnreadDot(baseImage, badge.count > 0) : baseImage);
      } catch { /* ignore */ }
    }
    if (!this.popoutWindows.has(appName)) {
      const targetTitle = label && label !== "•" ? `(${label}) ${appName}` : badge.hasDot ? `• ${appName}` : appName;
      if (win.getTitle() !== targetTitle) win.setTitle(targetTitle);
    }
  }

  private refreshEntry(entry: DockEntry): void {
    if (this.disposed) return;
    if (entry.kind === "mac") {
      this.sendMacCommand(entry, {
        name: entry.app.name,
        badge: formatBadgeCount(entry.badge.count, entry.badge.hasDot),
        poppedOut: this.host.isPoppedOut(entry.app.id),
      });
    } else {
      const target = entry.popout && !entry.popout.isDestroyed() ? entry.popout : entry.anchor;
      if (target && !target.isDestroyed()) {
        this.applyBadgeToWindow(target, entry.app.name, entry.baseImage, entry.badge);
      }
    }
  }

  private removeEntry(appId: string): void {
    const entry = this.entries.get(appId);
    if (!entry) return;
    this.entries.delete(appId);
    if (entry.kind === "mac") {
      entry.stopping = true;
      this.sendMacCommand(entry, { quit: true });
      try { entry.child.stdin.end(); } catch { /* ignore */ }
      setTimeout(() => {
        try { if (!entry.child.killed) entry.child.kill("SIGTERM"); } catch { /* ignore */ }
      }, 300);
    } else {
      entry.closing = true;
      if (entry.anchor && !entry.anchor.isDestroyed()) {
        try { entry.anchor.destroy(); } catch { /* ignore */ }
      }
    }
  }

  private async loadFavicon(appId: string, url: string): Promise<void> {
    const apply = (img: NativeImage) => {
      if (this.disposed) return;
      for (const [id, entry] of this.entries) {
        if (entry.faviconUrl !== url && id !== appId) continue;
        if (entry.faviconUrl !== url) continue;
        try {
          writeFileSync(entry.iconPath, img.resize({ width: 128, height: 128, quality: "best" }).toPNG());
        } catch { /* ignore */ }
        if (entry.kind === "mac") {
          this.sendMacCommand(entry, { icon: entry.iconPath });
        } else {
          entry.baseImage = img;
          const target = entry.popout && !entry.popout.isDestroyed() ? entry.popout : entry.anchor;
          if (target && !target.isDestroyed()) {
            try { target.setIcon(img); } catch { /* ignore */ }
            this.applyBadgeToWindow(target, entry.app.name, img, entry.badge);
          }
        }
      }
    };

    const cached = this.faviconCache.get(url);
    if (cached) { apply(cached); return; }
    if (this.pendingFetches.has(url)) return;
    this.pendingFetches.add(url);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) return;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength === 0 || buf.byteLength > 256 * 1024) return;
        const img = nativeImage.createFromBuffer(buf);
        if (img.isEmpty()) return;
        this.faviconCache.set(url, img);
        apply(img);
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
    for (const appId of [...this.entries.keys()]) {
      this.removeEntry(appId);
    }
    this.popoutWindows.clear();
  }
}

/** Clean up stale dock-app shim bundles on full uninstall / reset if needed. */
export function removeDockBundle(userDataDir: string, appId: string): void {
  try { rmSync(join(userDataDir, "dock-apps", `${safeBundleId(appId)}.app`), { recursive: true, force: true }); } catch { /* ignore */ }
}
