/** What the operating system lets Helm use: its permissions, asking for one, and the way to its settings. */
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { Notification, desktopCapturer, shell, systemPreferences } from "electron";
import type { OsPermissionKey, OsPermissionStatus, OsPermissionsSnapshot } from "../src/lib/permissions";
import { diag } from "./diagnostics";

const MAC_PRIVACY_URLS: Record<OsPermissionKey, string> = {
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  camera: "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
  screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  notifications: "x-apple.systempreferences:com.apple.preference.notifications",
};

const WIN_PRIVACY_URLS: Record<OsPermissionKey, string> = {
  microphone: "ms-settings:privacy-microphone",
  camera: "ms-settings:privacy-webcam",
  screen: "ms-settings:privacy-broadfilesystemaccess",
  accessibility: "ms-settings:easeofaccess",
  notifications: "ms-settings:notifications",
};

export interface PermissionsManagerHooks {
  onSendTestNotification: () => void;
}

const HELM_MAC_BUNDLE_ID = "dev.helm.desktop";

/**
 * Inspect macOS Notification Center preferences (`~/Library/Preferences/com.apple.ncprefs.plist`)
 * so Helm reports the real registration / authorization state instead of blindly assuming
 * `Notification.isSupported() === true` means macOS granted permission.
 */
export function parseMacNotificationCenterStatus(ncprefsJson: string, bundleId = HELM_MAC_BUNDLE_ID): OsPermissionStatus {
  try {
    const parsed = JSON.parse(ncprefsJson) as { apps?: Array<Record<string, unknown>> };
    const apps = Array.isArray(parsed?.apps) ? parsed.apps : [];
    const target = bundleId.toLowerCase();
    const entry = apps.find((item) => typeof item?.["bundle-id"] === "string" && item["bundle-id"].toLowerCase() === target);
    if (!entry) return "not-determined";
    if (entry.auth === 1) return "denied";
    const flags = typeof entry.flags === "number" ? entry.flags : undefined;
    // Bit 12 (0x1000) is set when the user explicitly toggles notifications Off for an app in System Settings.
    if (flags !== undefined && (flags === 0 || ((flags & 0x1000) !== 0 && (flags & (1 << 25)) === 0))) {
      return "denied";
    }
    return "granted";
  } catch {
    return "unknown";
  }
}

const MAC_NOTIF_CACHE_TTL_MS = 5_000;
let macNotifCache: { status: OsPermissionStatus; checkedAt: number } | undefined;

function readMacNotificationStatus(): OsPermissionStatus {
  if (!Notification.isSupported()) return "unsupported";
  const now = Date.now();
  if (macNotifCache && now - macNotifCache.checkedAt < MAC_NOTIF_CACHE_TTL_MS) {
    return macNotifCache.status;
  }
  try {
    const plistPath = join(homedir(), "Library", "Preferences", "com.apple.ncprefs.plist");
    const json = execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const status = parseMacNotificationCenterStatus(json);
    macNotifCache = { status, checkedAt: now };
    return status;
  } catch {
    macNotifCache = { status: "not-determined", checkedAt: now };
    return "not-determined";
  }
}

export class PermissionsManager {
  private readonly inflightOsAsks = new Map<string, Promise<boolean>>();

  constructor(private readonly hooks: PermissionsManagerHooks) {}

  getOsPermissions(): OsPermissionsSnapshot {
    const checkedAt = new Date().toISOString();
    const platform = process.platform;
    if (platform === "darwin") {
      const readMedia = (kind: "microphone" | "camera" | "screen"): OsPermissionStatus => {
        try {
          return systemPreferences.getMediaAccessStatus(kind) as OsPermissionStatus;
        } catch {
          return "unknown";
        }
      };
      let accessibility: boolean | "unsupported" = false;
      try {
        accessibility = systemPreferences.isTrustedAccessibilityClient(false);
      } catch {
        accessibility = "unsupported";
      }
      return {
        platform,
        microphone: readMedia("microphone"),
        camera: readMedia("camera"),
        screen: readMedia("screen"),
        accessibility,
        notifications: readMacNotificationStatus(),
        checkedAt,
      };
    }
    const notifications = Notification.isSupported() ? "granted" : "unsupported";
    return {
      platform,
      microphone: "granted",
      camera: "granted",
      screen: "granted",
      accessibility: "unsupported",
      notifications,
      checkedAt,
    };
  }

  async requestOsPermission(kind: OsPermissionKey): Promise<OsPermissionsSnapshot> {
    if (process.platform === "darwin") {
      if (kind === "microphone" || kind === "camera") {
        const current = this.getOsPermissions()[kind];
        if (current === "not-determined") {
          await this.coalescedOsMediaAsk(kind);
        } else if (current !== "granted") {
          await this.openOsPermissionSettings(kind);
        }
      } else if (kind === "screen") {
        // Triggering a 1x1 capture probe registers Helm in macOS Screen Recording list on first run.
        try {
          await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } });
        } catch {
          /* expected if denied */
        }
        if (this.getOsPermissions().screen !== "granted") {
          await this.openOsPermissionSettings("screen");
        }
      } else if (kind === "accessibility") {
        try {
          systemPreferences.isTrustedAccessibilityClient(true);
        } catch {
          /* ignore */
        }
        await this.openOsPermissionSettings("accessibility");
      } else if (kind === "notifications") {
        // A real notification also registers Helm in macOS Notification Center.
        this.hooks.onSendTestNotification();
      }
    } else if (kind === "notifications") {
      this.hooks.onSendTestNotification();
    } else {
      await this.openOsPermissionSettings(kind);
    }
    const os = this.getOsPermissions();
    diag.info("permissions", "OS permission requested", { kind, status: os[kind] });
    return os;
  }

  async openOsPermissionSettings(kind: OsPermissionKey): Promise<boolean> {
    const url = process.platform === "darwin"
      ? MAC_PRIVACY_URLS[kind]
      : process.platform === "win32"
        ? WIN_PRIVACY_URLS[kind]
        : undefined;
    if (!url) return false;
    try {
      await shell.openExternal(url);
      diag.info("permissions", "opened OS privacy settings", { kind });
      return true;
    } catch (error) {
      diag.warn("permissions", "could not open OS privacy settings", { kind, error });
      return false;
    }
  }

  private coalescedOsMediaAsk(kind: "microphone" | "camera"): Promise<boolean> {
    const existing = this.inflightOsAsks.get(kind);
    if (existing) return existing;
    const p = systemPreferences.askForMediaAccess(kind).catch(() => false).finally(() => {
      this.inflightOsAsks.delete(kind);
    });
    this.inflightOsAsks.set(kind, p);
    return p;
  }
}
