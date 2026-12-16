import { z } from "zod";
import { Timestamp } from "./common";
import { PodId } from "./ids";

/** Synced setting key storing user-created sidebar Web Apps (Slack, Admin, Gmail, etc.). */
export const WEB_APPS_SETTING_KEY = "workspace.web_apps";

export const WebApp = z.object({
  id: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(60),
  url: z.url(),
  /** Optional emoji, icon key, or favicon URL. */
  icon: z.string().trim().min(1).max(300).optional(),
  /** Optional regex patterns (matched against clicked URLs) that should route straight into this app. */
  urlPatterns: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
  /** Pin this Web App to the OS Dock / Taskbar (bottom bar) with its own live unread badge (default false). */
  showInDock: z.boolean().optional(),
  /** @deprecated Alias for `showInDock` from earlier versions. */
  showInTray: z.boolean().optional(),
  /** Load this Web App in the background when Helm launches so notifications & counts stay live (default true). */
  preloadOnStart: z.boolean().optional(),
  /**
   * Show this app's desktop notifications without Helm's OS notification sound (treated as `false` when omitted).
   * Useful for apps like Slack that already play their own in-page sound, avoiding a double ding.
   */
  silentNotifications: z.boolean().optional(),
  order: z.number().int().default(0),
  createdAt: Timestamp,
});
export type WebApp = z.infer<typeof WebApp>;

export const WebAppUpsertInput = z.object({
  id: z.string().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(60),
  url: z.url(),
  icon: z.string().trim().min(1).max(300).nullish(),
  urlPatterns: z.array(z.string().trim().min(1).max(300)).max(20).nullish(),
  showInDock: z.boolean().optional(),
  showInTray: z.boolean().optional(),
  preloadOnStart: z.boolean().optional(),
  silentNotifications: z.boolean().optional(),
  order: z.number().int().optional(),
});
export type WebAppUpsertInput = z.infer<typeof WebAppUpsertInput>;

/** Live tab inside the pod-hosted Chromium browser (single persistent profile). */
export const PodBrowserTab = z.object({
  tabId: z.number().int().nonnegative(),
  url: z.string(),
  title: z.string(),
  favIconUrl: z.string().optional(),
  /** Set when this tab backs a sidebar Web App (e.g. Slack, Admin, Gmail). */
  appId: z.string().optional(),
  /** Pinned tabs sit at the start of the Browser top tab strip. */
  pinned: z.boolean().default(false),
  active: z.boolean().default(false),
  loading: z.boolean().default(false),
  canGoBack: z.boolean().default(false),
  canGoForward: z.boolean().default(false),
  /** True when the owner paused agent actions on this tab (human takeover). */
  paused: z.boolean().default(false),
  /** True while an agent tool call is actively driving this tab. */
  agentActive: z.boolean().default(false),
});
export type PodBrowserTab = z.infer<typeof PodBrowserTab>;

/** Client -> helmd frames on `WS /api/browser/stream`. */
export const BrowserStreamClientMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("subscribe"),
    tabId: z.number().int().nonnegative(),
    width: z.number().int().min(160).max(4096),
    height: z.number().int().min(120).max(4096),
    dpr: z.number().min(0.5).max(3).default(1),
    quality: z.number().int().min(20).max(95).default(78),
  }),
  z.object({
    type: z.literal("resize"),
    width: z.number().int().min(160).max(4096),
    height: z.number().int().min(120).max(4096),
    dpr: z.number().min(0.5).max(3).default(1),
  }),
  z.object({
    type: z.literal("mouse"),
    action: z.enum(["move", "down", "up", "wheel"]),
    x: z.number(),
    y: z.number(),
    button: z.enum(["none", "left", "middle", "right"]).optional(),
    buttons: z.number().int().nonnegative().optional(),
    clickCount: z.number().int().min(0).max(4).optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional(),
    modifiers: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("key"),
    action: z.enum(["down", "up", "char"]),
    key: z.string(),
    code: z.string().optional(),
    text: z.string().optional(),
    keyCode: z.number().int().optional(),
    modifiers: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal("paste"),
    text: z.string(),
  }),
  z.object({
    type: z.literal("navigate"),
    url: z.string().min(1),
  }),
  z.object({
    type: z.literal("nav_action"),
    action: z.enum(["back", "forward", "reload"]),
  }),
  z.object({
    type: z.literal("takeover"),
    paused: z.boolean(),
  }),
]);
export type BrowserStreamClientMessage = z.infer<typeof BrowserStreamClientMessage>;

/** helmd -> Client JSON control frames on `WS /api/browser/stream` (binary frames carry raw JPEG bytes). */
export const BrowserStreamServerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("meta"), tab: PodBrowserTab }),
  z.object({
    type: z.literal("frame"),
    tabId: z.number().int().nonnegative(),
    mimeType: z.enum(["image/jpeg", "image/png"]),
    data: z.string(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    timestamp: z.number().optional(),
  }),
  z.object({ type: z.literal("closed"), tabId: z.number().int().nonnegative() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type BrowserStreamServerMessage = z.infer<typeof BrowserStreamServerMessage>;

/* ------------------------------ Mesh Open Tabs ------------------------------ */

/**
 * Synced setting key prefix (`mesh.tabs.<podId>`) holding each pod's latest
 * open-tab snapshot. URL-only: never cookies, sessions, storage or credentials.
 */
export const MESH_TABS_SETTING_PREFIX = "mesh.tabs.";
/** Tabs kept per published pod snapshot. */
export const MESH_TABS_MAX_PER_POD = 100;

/** One open tab on a device, as shared with the mesh (URL + title only). */
export const DeviceTabSnapshot = z.object({
  id: z.string().min(1).max(120),
  url: z.string().min(1).max(2048),
  title: z.string().max(300).default(""),
  appId: z.string().max(120).optional(),
  pinned: z.boolean().optional(),
  active: z.boolean().optional(),
  updatedAt: Timestamp.optional(),
});
export type DeviceTabSnapshot = z.infer<typeof DeviceTabSnapshot>;

/** A pod's published open tabs (`mesh.tabs.<podId>`). */
export const PodTabsSnapshot = z.object({
  podId: PodId,
  podName: z.string().min(1),
  os: z.enum(["macos", "linux", "windows", "android", "ios"]).optional(),
  updatedAt: Timestamp,
  tabs: z.array(DeviceTabSnapshot).max(200),
});
export type PodTabsSnapshot = z.infer<typeof PodTabsSnapshot>;

/**
 * Normalize a tab URL for the mesh: only `http:` / `https:` URLs without
 * embedded credentials (`user:pass@`) pass; everything else returns `null`.
 */
export function sanitizeMeshTabUrl(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (!url.hostname) return null;
  const out = url.toString();
  return out.length > 2048 ? null : out;
}
