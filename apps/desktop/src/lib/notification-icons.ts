/**
 * Pure (Electron-free) helpers that decide which image a desktop notification should carry,
 * so a Slack notification shows the Slack icon, an Admin notification the Admin icon, etc.
 */
import type { WebApp } from "@helm/protocol";

/** Remote or inline image URL we are willing to fetch/decode for an icon. */
export function isIconUrl(value: string | undefined): boolean {
  return !!value && /^(?:https?:\/\/|data:image\/)/i.test(value.trim());
}

/**
 * Strict allow-list for image data URLs embedded in HTML (`<img src>` in the floating banner):
 * raster image types only, base64 payload only, so nothing can break out of the attribute.
 */
export function isSafeImageDataUrl(value: string | undefined): value is string {
  return !!value
    && value.length <= 1_500_000
    && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);
}

/** Derive a site's `/favicon.ico` from any http(s) URL. */
export function originFaviconUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return `${parsed.origin}/favicon.ico`;
  } catch {
    return undefined;
  }
}

/** Resolve a possibly-relative notification `icon` against the page that raised it. */
export function absoluteIconUrl(icon: string | undefined, pageUrl: string | undefined): string | undefined {
  const trimmed = icon?.trim();
  if (!trimmed) return undefined;
  if (isIconUrl(trimmed)) return trimmed;
  try {
    const resolved = new URL(trimmed, pageUrl).toString();
    return /^https?:\/\//i.test(resolved) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

/** A short, non-URL `app.icon` (typically an emoji like "💬"), shown as-is in the floating banner. */
export function appIconEmoji(icon: string | undefined): string | undefined {
  const trimmed = icon?.trim();
  if (!trimmed || isIconUrl(trimmed) || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.length > 16) return undefined;
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(trimmed)].length;
  return graphemes <= 2 ? trimmed : undefined;
}

export interface NotificationIconContext {
  /** Web App owning the tab, if any. */
  app?: Pick<WebApp, "id" | "url" | "icon">;
  /** The tab's live favicon (`tab.info.favIconUrl`). */
  tabFavIconUrl?: string;
  /** The tab's current URL (origin favicon fallback for plain browser tabs). */
  tabUrl?: string;
  /** `icon` passed to `new Notification(title, { icon })` by the page. */
  rawIcon?: string;
  /** Page that raised the notification (resolves relative `rawIcon`). */
  pageUrl?: string;
}

export interface NotificationIconPlan {
  /** Image sources to try, most preferred first (deduplicated). */
  sources: string[];
  /** A configured emoji / short glyph for the floating banner (no NativeImage possible). */
  emoji?: string;
  /** Stable cache key for "this app's notification icon" (lets a resolved icon be reused instantly). */
  cacheKey?: string;
}

/**
 * Icon source precedence:
 * - Web App tab: configured `app.icon` URL → live tab favicon → app origin `/favicon.ico` → page-supplied `raw.icon`.
 * - Plain browser tab: live tab favicon → page-supplied `raw.icon` → tab origin `/favicon.ico`.
 */
export function planNotificationIcon(ctx: NotificationIconContext): NotificationIconPlan {
  const sources: string[] = [];
  const push = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && isIconUrl(trimmed) && !sources.includes(trimmed)) sources.push(trimmed);
  };
  const rawIcon = absoluteIconUrl(ctx.rawIcon, ctx.pageUrl);

  if (ctx.app) {
    const configured = ctx.app.icon?.trim();
    if (isIconUrl(configured)) push(configured);
    push(ctx.tabFavIconUrl);
    push(originFaviconUrl(ctx.app.url));
    push(rawIcon);
    const emoji = appIconEmoji(configured);
    return { sources, ...(emoji && { emoji }), cacheKey: `app:${ctx.app.id}` };
  }

  push(ctx.tabFavIconUrl);
  push(rawIcon);
  push(originFaviconUrl(ctx.tabUrl ?? ctx.pageUrl));
  return { sources };
}

/** Sources worth fetching ahead of time for a configured Web App (so its first notification is instant). */
export function prewarmSourcesForApp(app: Pick<WebApp, "url" | "icon">, liveFavIconUrl?: string): string[] {
  return planNotificationIcon({ app: { id: "_", ...app }, tabFavIconUrl: liveFavIconUrl }).sources;
}
