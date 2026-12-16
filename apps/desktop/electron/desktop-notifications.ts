/**
 * Native OS notification delivery with Helm's floating-banner fallback. Electron classes are injected
 * (only types are imported here) so the flow is unit-testable outside Electron.
 */
import type { NativeImage, Notification, NotificationConstructorOptions } from "electron";
import type { BannerNotificationOptions } from "./notification-banner-html";

export interface DesktopNotificationOptions {
  title: string;
  subtitle?: string;
  body?: string;
  silent?: boolean;
  onClick?: () => void;
  /**
   * Web App icon. On macOS Electron attaches it as the notification's right-hand thumbnail
   * (`contentImage`); on Windows/Linux it is the notification's main icon.
   */
  icon?: NativeImage;
  /** PNG data URL of {@link icon} for the floating banner fallback. */
  iconDataUrl?: string;
  /** Configured emoji glyph for the floating banner when the app uses one instead of an image. */
  iconEmoji?: string;
}

export interface DesktopNotificationDeps {
  Notification: { new (options: NotificationConstructorOptions): Notification; isSupported(): boolean };
  showBanner: (opts: BannerNotificationOptions) => void;
  isDisposed: () => boolean;
  /** True when the OS may silently drop native notifications (unsigned macOS builds), arming a quick banner fallback. */
  nativeMayBeDropped: boolean;
  reportResult?: (ok: boolean, error?: string) => void;
  fallbackDelayMs?: number;
}

/** Electron `Notification` options, attaching the icon only when it is a real, non-empty image. */
export function nativeNotificationOptions(opts: DesktopNotificationOptions): NotificationConstructorOptions {
  const icon = opts.icon && !opts.icon.isEmpty() ? opts.icon : undefined;
  return {
    title: opts.title,
    ...(opts.subtitle ? { subtitle: opts.subtitle } : {}),
    body: opts.body ?? "",
    silent: !!opts.silent,
    ...(icon ? { icon } : {}),
  };
}

/** Banner options: emoji (the app's configured glyph, as in Helm's sidebar) wins over the fetched image. */
export function bannerNotificationOptions(opts: DesktopNotificationOptions): BannerNotificationOptions {
  const { icon: _icon, iconDataUrl, iconEmoji, ...rest } = opts;
  return {
    ...rest,
    ...(iconEmoji ? { iconEmoji } : iconDataUrl ? { iconDataUrl } : {}),
  };
}

/**
 * Live native notifications. Electron drops a `Notification`'s `click` listener once the object is garbage-collected,
 * and macOS then only activates Helm (raising the main window where it was) instead of routing to the source tab /
 * its pop-out window. Hold each one until it is clicked, closed or fails; the oldest are released past the cap
 * (Notification Center keeps alerts for a long time, and a stale one at worst just activates Helm).
 */
const live: Notification[] = [];
export const MAX_LIVE_NOTIFICATIONS = 100;

function retain(notification: Notification): void {
  live.push(notification);
  if (live.length > MAX_LIVE_NOTIFICATIONS) live.splice(0, live.length - MAX_LIVE_NOTIFICATIONS);
}

function release(notification: Notification): void {
  const index = live.indexOf(notification);
  if (index >= 0) live.splice(index, 1);
}

/** Notifications currently held for click routing (tests). */
export function liveNotificationCount(): number {
  return live.length;
}

export function deliverDesktopNotification(opts: DesktopNotificationOptions, deps: DesktopNotificationDeps): void {
  if (deps.isDisposed()) return;
  let settled = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  const showFallback = () => {
    if (settled || deps.isDisposed()) return;
    settled = true;
    clearTimeout(fallbackTimer);
    deps.showBanner(bannerNotificationOptions(opts));
  };

  if (!deps.Notification.isSupported()) {
    showFallback();
    return;
  }

  try {
    const osNotif = new deps.Notification(nativeNotificationOptions(opts));
    osNotif.on("show", () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      deps.reportResult?.(true);
    });
    osNotif.on("failed", (_event, error) => {
      release(osNotif);
      deps.reportResult?.(false, error);
      showFallback();
    });
    osNotif.on("close", () => release(osNotif));
    if (opts.onClick) {
      osNotif.on("click", () => {
        release(osNotif);
        try { opts.onClick?.(); } catch { /* ignore */ }
      });
      retain(osNotif);
    }
    if (deps.nativeMayBeDropped) {
      // Unsigned macOS Electron 42+ builds often fail or silently drop UNUserNotificationCenter alerts.
      fallbackTimer = setTimeout(showFallback, deps.fallbackDelayMs ?? 250);
    }
    osNotif.show();
  } catch (error) {
    deps.reportResult?.(false, error instanceof Error ? error.message : String(error));
    showFallback();
  }
}
