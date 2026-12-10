/**
 * Shared Web App icon loader + in-memory cache (used by the OS tray icons and desktop notifications).
 *
 * Fetches an icon URL (session-aware, so authenticated favicons load), decodes PNG/JPEG/ICO directly,
 * rasterizes SVG/WebP/GIF through Chromium, and normalizes the result into a crisp 64×64 / 128×128
 * `NativeImage` plus a `data:image/png;base64,...` URL for Helm's floating banner.
 */
import { nativeImage, type NativeImage } from "electron";
import { planNotificationIcon, type NotificationIconPlan } from "../src/lib/notification-icons";
import { decodeDataUrl, decodeIco, notificationIconSize, sniffImageKind, type ImageKind } from "./icon-codec";

export interface ResolvedAppIcon {
  /** Normalized square icon (64 or 128 px), never empty. */
  image: NativeImage;
  /** `data:image/png;base64,...` of {@link image}. */
  dataUrl: string;
  /** The source URL this icon was loaded from. */
  source: string;
}

export interface AppIconCacheOptions {
  /** Session-aware fetch (carries Web App cookies). Defaults to global `fetch`. */
  fetchUrl?: (url: string, signal: AbortSignal) => Promise<Response>;
  /** Rasterize an image data URL (SVG/WebP/GIF/odd ICO) into a `data:image/png` URL of `size`×`size`. */
  rasterize?: (dataUrl: string, size: number) => Promise<string | undefined>;
  /** Max cached icons (LRU). */
  maxEntries?: number;
  /** Background fetch timeout per URL. */
  fetchTimeoutMs?: number;
  /** How long a failed URL is skipped before retrying. */
  failureTtlMs?: number;
}

const MAX_ICON_BYTES = 2 * 1024 * 1024;
const RASTER_MIME: Partial<Record<ImageKind, string>> = {
  svg: "image/svg+xml",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  bmp: "image/bmp",
};

/** Default on-demand budget before a notification is shown without its icon. */
export const NOTIFICATION_ICON_BUDGET_MS = 400;

export class AppIconCache {
  private readonly cache = new Map<string, ResolvedAppIcon>();
  private readonly aliases = new Map<string, string>();
  private readonly failures = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<ResolvedAppIcon | undefined>>();
  private readonly maxEntries: number;
  private readonly fetchTimeoutMs: number;
  private readonly failureTtlMs: number;
  private disposed = false;

  constructor(private readonly opts: AppIconCacheOptions = {}) {
    this.maxEntries = opts.maxEntries ?? 64;
    this.fetchTimeoutMs = opts.fetchTimeoutMs ?? 6_000;
    this.failureTtlMs = opts.failureTtlMs ?? 60_000;
  }

  /** Synchronous cache lookup for a single URL. */
  get(url: string): ResolvedAppIcon | undefined {
    const hit = this.cache.get(url);
    if (hit) {
      // Refresh LRU position.
      this.cache.delete(url);
      this.cache.set(url, hit);
    }
    return hit;
  }

  /**
   * Instant (0 ms) lookup: the first cached source in plan order, else the icon last resolved for the
   * plan's app. Sources ahead of the hit that were never tried are loaded in the background so the
   * next notification upgrades to the preferred icon.
   */
  peek(plan: NotificationIconPlan): ResolvedAppIcon | undefined {
    for (let i = 0; i < plan.sources.length; i++) {
      const hit = this.get(plan.sources[i]!);
      if (!hit) continue;
      for (const earlier of plan.sources.slice(0, i)) if (!this.hasFailed(earlier)) void this.load(earlier);
      if (plan.cacheKey) this.aliases.set(plan.cacheKey, hit.source);
      return hit;
    }
    const alias = plan.cacheKey ? this.aliases.get(plan.cacheKey) : undefined;
    return alias ? this.get(alias) : undefined;
  }

  /**
   * Resolve the best icon for a plan within `budgetMs`. Cached icons return immediately; otherwise
   * sources are tried in order until one decodes or the budget runs out (loads keep going in the
   * background and warm the cache for the next notification).
   */
  async resolve(plan: NotificationIconPlan, budgetMs = NOTIFICATION_ICON_BUDGET_MS): Promise<ResolvedAppIcon | undefined> {
    const cached = this.peek(plan);
    if (cached || plan.sources.length === 0) return cached;
    const work = (async () => {
      for (const source of plan.sources) {
        if (this.hasFailed(source)) continue;
        const icon = await this.load(source);
        if (icon) return icon;
      }
      return undefined;
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), budgetMs); });
    try {
      const icon = await Promise.race([work, timeout]);
      if (icon && plan.cacheKey) this.aliases.set(plan.cacheKey, icon.source);
      return icon ?? this.peek(plan);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Fetch ahead of time so the first notification gets its icon in 0 ms. */
  prewarm(sources: readonly string[]): void {
    for (const source of sources) {
      if (!this.cache.has(source) && !this.hasFailed(source)) void this.load(source);
    }
  }

  /** Prewarm the notification icon sources of a configured Web App. */
  prewarmApp(app: Parameters<typeof planNotificationIcon>[0]["app"], liveFavIconUrl?: string): void {
    if (!app) return;
    // Only the most-preferred couple of sources: the origin favicon is a fallback fetched on demand.
    this.prewarm(planNotificationIcon({ app, tabFavIconUrl: liveFavIconUrl }).sources.slice(0, 2));
  }

  /** Load (or return the cached) icon for one URL; deduplicates concurrent requests. */
  load(url: string): Promise<ResolvedAppIcon | undefined> {
    const cached = this.get(url);
    if (cached) return Promise.resolve(cached);
    if (this.disposed || this.hasFailed(url)) return Promise.resolve(undefined);
    const pending = this.inflight.get(url);
    if (pending) return pending;
    const task = this.fetchAndDecode(url)
      .then((icon) => {
        if (icon && !this.disposed) this.store(icon);
        else this.failures.set(url, Date.now() + this.failureTtlMs);
        return icon;
      })
      .catch(() => {
        this.failures.set(url, Date.now() + this.failureTtlMs);
        return undefined;
      })
      .finally(() => { this.inflight.delete(url); });
    this.inflight.set(url, task);
    return task;
  }

  dispose(): void {
    this.disposed = true;
    this.cache.clear();
    this.aliases.clear();
    this.inflight.clear();
  }

  private hasFailed(url: string): boolean {
    const until = this.failures.get(url);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.failures.delete(url);
    return false;
  }

  private store(icon: ResolvedAppIcon): void {
    this.cache.delete(icon.source);
    this.cache.set(icon.source, icon);
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private async fetchAndDecode(url: string): Promise<ResolvedAppIcon | undefined> {
    let bytes: Uint8Array;
    let mime: string | undefined;
    if (/^data:/i.test(url)) {
      const decoded = decodeDataUrl(url);
      if (!decoded || !decoded.mime.startsWith("image/")) return undefined;
      bytes = decoded.bytes;
      mime = decoded.mime;
    } else if (/^https?:\/\//i.test(url)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
      try {
        const res = await (this.opts.fetchUrl ? this.opts.fetchUrl(url, controller.signal) : fetch(url, { signal: controller.signal }));
        if (!res.ok) return undefined;
        mime = res.headers.get("content-type") ?? undefined;
        bytes = new Uint8Array(await res.arrayBuffer());
      } finally {
        clearTimeout(timer);
      }
    } else {
      return undefined;
    }
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_ICON_BYTES) return undefined;
    const image = await this.decode(bytes, mime);
    if (!image || image.isEmpty()) return undefined;
    const { width, height } = image.getSize();
    if (!width || !height) return undefined;
    const size = notificationIconSize(width, height);
    const normalized = width === size && height === size
      ? image
      : image.resize(width >= height ? { width: size, quality: "best" } : { height: size, quality: "best" });
    if (normalized.isEmpty()) return undefined;
    return { image: normalized, dataUrl: normalized.toDataURL(), source: url };
  }

  private async decode(bytes: Uint8Array, mime: string | undefined): Promise<NativeImage | undefined> {
    const kind = sniffImageKind(bytes, mime);
    if (kind === "png" || kind === "jpeg") {
      const img = nativeImage.createFromBuffer(Buffer.from(bytes));
      if (!img.isEmpty()) return img;
    }
    if (kind === "ico") {
      const frame = decodeIco(bytes);
      if (frame?.kind === "png") {
        const img = nativeImage.createFromBuffer(Buffer.from(frame.data));
        if (!img.isEmpty()) return img;
      } else if (frame?.kind === "bgra") {
        const img = nativeImage.createFromBitmap(Buffer.from(frame.data), { width: frame.width, height: frame.height });
        if (!img.isEmpty()) return img;
      }
    }
    const rasterMime = RASTER_MIME[kind] ?? (kind === "unknown" && mime?.toLowerCase().startsWith("image/") ? mime.split(";")[0] : undefined);
    if (!rasterMime || !this.opts.rasterize) return undefined;
    const png = await this.opts.rasterize(`data:${rasterMime};base64,${Buffer.from(bytes).toString("base64")}`, 128);
    if (!png || !/^data:image\/png;base64,/.test(png)) return undefined;
    const img = nativeImage.createFromDataURL(png);
    return img.isEmpty() ? undefined : img;
  }
}

/**
 * Page script that draws an image data URL onto a `size`×`size` canvas and returns a PNG data URL
 * (or `null`). Run inside Helm's own trusted shell renderer; `<img>`-context SVG cannot execute script.
 */
export function rasterizeScript(dataUrl: string, size: number): string {
  return `new Promise((resolve) => {
  const img = new Image();
  const size = ${Math.max(16, Math.min(256, Math.round(size)))};
  img.onload = () => {
    try {
      const w = img.naturalWidth || size, h = img.naturalHeight || size;
      const scale = size / Math.max(w, h);
      const c = document.createElement("canvas");
      c.width = size; c.height = size;
      const ctx = c.getContext("2d");
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, (size - w * scale) / 2, (size - h * scale) / 2, w * scale, h * scale);
      resolve(c.toDataURL("image/png"));
    } catch { resolve(null); }
  };
  img.onerror = () => resolve(null);
  img.src = ${JSON.stringify(dataUrl)};
})`;
}
