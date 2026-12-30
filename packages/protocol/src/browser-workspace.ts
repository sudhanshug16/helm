import { z } from "zod";
import { Timestamp } from "./common";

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
  /** True while an agent tool call is actively driving this tab. */
  agentActive: z.boolean().default(false),
});
export type PodBrowserTab = z.infer<typeof PodBrowserTab>;

/**
 * Normalize an address to open: only `http:` / `https:` URLs without
 * embedded credentials (`user:pass@`) pass; everything else returns `null`.
 */
export function safeWebUrl(raw: string): string | null {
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
  const out = url.toString();
  return out.length > 2048 ? null : out;
}
