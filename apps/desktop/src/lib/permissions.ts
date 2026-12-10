/**
 * Shared types & pure helpers for Helm Desktop's two-layer Permissions system:
 *  1. OS / System permissions (macOS TCC / Windows / Linux: Microphone, Camera, Screen Recording, Accessibility, Notifications)
 *  2. Site & Web App permissions persisted per origin (Allow / Ask / Block) + live diagnostic activity log.
 */

export type OsPermissionKey = "microphone" | "camera" | "screen" | "accessibility" | "notifications";
export type OsPermissionStatus = "granted" | "denied" | "restricted" | "not-determined" | "unknown" | "unsupported";

export interface OsPermissionsSnapshot {
  platform: string;
  microphone: OsPermissionStatus;
  camera: OsPermissionStatus;
  screen: OsPermissionStatus;
  accessibility: boolean | "unsupported";
  notifications: "granted" | "unsupported";
  checkedAt: string;
}

export const SITE_CAPABILITIES = [
  "microphone",
  "camera",
  "screen",
  "notifications",
  "location",
  "clipboard",
] as const;

export type SiteCapability = (typeof SITE_CAPABILITIES)[number];
export type SitePermissionDecision = "allow" | "ask" | "block";

export interface SitePermissionRule {
  origin: string;
  rules: Partial<Record<SiteCapability, SitePermissionDecision>>;
  updatedAt: string;
}

export type PermissionOutcome =
  | "allowed"
  | "prompted_allow"
  | "prompted_block"
  | "prompted_dismiss"
  | "blocked_by_site"
  | "blocked_by_os"
  | "unsupported";

export interface PermissionActivityEntry {
  id: string;
  timestamp: string;
  origin: string;
  capability: SiteCapability;
  rawPermission: string;
  osStatus: OsPermissionStatus;
  siteRule: SitePermissionDecision;
  outcome: PermissionOutcome;
  reason: string;
}

export interface PermissionsSnapshot {
  os: OsPermissionsSnapshot;
  sites: SitePermissionRule[];
  activity: PermissionActivityEntry[];
}

export const CAPABILITY_LABELS: Record<SiteCapability, string> = {
  microphone: "Microphone",
  camera: "Camera",
  screen: "Screen Share",
  notifications: "Notifications",
  location: "Location",
  clipboard: "Clipboard",
};

/** Default site decision when no explicit per-origin rule exists. */
export function defaultSiteDecision(capability: SiteCapability): SitePermissionDecision {
  if (capability === "notifications" || capability === "clipboard") return "allow";
  return "ask";
}

/** Normalize any URL or host input into a canonical origin (`https://app.slack.com`). */
export function normalizePermissionOrigin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const url = /^https?:\/\//i.test(trimmed) ? new URL(trimmed) : new URL(`https://${trimmed}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export function hostLabelOfOrigin(origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

/** Non-sensitive Electron permissions that should always pass without nagging. */
export const AUTO_ALLOWED_ELECTRON_PERMISSIONS = new Set([
  "fullscreen",
  "pointerLock",
  "mediaKeySystem",
  "openExternal",
  "speaker-selection",
]);

/**
 * Map an Electron permission request/check into Helm's granular SiteCapabilities.
 * Returns `null` when the permission is auto-allowed or unknown/unsupported.
 */
export function mapElectronPermission(
  permission: string,
  details?: { mediaTypes?: string[] },
): SiteCapability[] | "auto-allow" | "deny" {
  if (AUTO_ALLOWED_ELECTRON_PERMISSIONS.has(permission)) return "auto-allow";
  switch (permission) {
    case "media": {
      const types = details?.mediaTypes;
      if (Array.isArray(types) && types.length > 0) {
        const caps: SiteCapability[] = [];
        if (types.includes("audio")) caps.push("microphone");
        if (types.includes("video")) caps.push("camera");
        if (caps.length > 0) return caps;
      }
      // Generic `media` check without mediaTypes (e.g. device enumeration): check mic + camera.
      return ["microphone", "camera"];
    }
    case "audioCapture":
      return ["microphone"];
    case "videoCapture":
      return ["camera"];
    case "display-capture":
    case "window-management":
      return ["screen"];
    case "notifications":
      return ["notifications"];
    case "geolocation":
      return ["location"];
    case "clipboard-read":
    case "clipboard-sanitized-write":
      return ["clipboard"];
    default:
      return "deny";
  }
}

/** Which OS permission gates a given SiteCapability (if any). */
export function osGateForCapability(capability: SiteCapability): "microphone" | "camera" | "screen" | undefined {
  if (capability === "microphone" || capability === "camera" || capability === "screen") return capability;
  return undefined;
}
