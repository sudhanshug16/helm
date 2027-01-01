/** Secret name for the user's Helm Hub API key (the raw key never goes into synced settings). */
export const HUB_API_KEY_SECRET = "hub_api_key";

/** Normalize a Hub base URL (`hub.example.com` → `https://hub.example.com`, no trailing slash). */
export function normalizeHubUrl(value: string): string {
  const entered = value.trim();
  if (!entered) return "";
  const url = new URL(entered.includes("://") ? entered : `https://${entered}`);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Use an http(s) Hub URL without credentials.");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
