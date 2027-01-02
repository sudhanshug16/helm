import { hasBidiControls } from "@helm/protocol";

/**
 * Convert a `slack://` desktop deep link into a navigable `https://app.slack.com/...` URL.
 * Supports `slack://channel?team=T…&id=C…&message=…`, `slack://user?team=T…&id=U…`, and `slack://open?team=T…`.
 */
export function convertSlackDeepLink(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!/^slack:\/\//i.test(trimmed) || /[\u0000-\u001f\u007f]/.test(trimmed) || hasBidiControls(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    const action = (parsed.hostname || parsed.pathname.replace(/^\/+/, "")).toLowerCase();
    const team = parsed.searchParams.get("team")?.trim();
    const id = parsed.searchParams.get("id")?.trim();
    const message = parsed.searchParams.get("message")?.trim();
    const threadTs = parsed.searchParams.get("thread_ts")?.trim();

    if (action === "channel" && id) {
      if (message) {
        const pTs = message.replace(/\./g, "");
        const base = `https://app.slack.com/archives/${encodeURIComponent(id)}/p${encodeURIComponent(pTs)}`;
        return threadTs ? `${base}?thread_ts=${encodeURIComponent(threadTs)}&cid=${encodeURIComponent(id)}` : base;
      }
      if (team) return `https://app.slack.com/client/${encodeURIComponent(team)}/${encodeURIComponent(id)}`;
      return `https://app.slack.com/archives/${encodeURIComponent(id)}`;
    }
    if (action === "user" && team && id) {
      return `https://app.slack.com/client/${encodeURIComponent(team)}/${encodeURIComponent(id)}`;
    }
    if (team) return `https://app.slack.com/client/${encodeURIComponent(team)}`;
    return "https://app.slack.com/client";
  } catch {
    return "https://app.slack.com/client";
  }
}

const BLOCKED_EXTERNAL_SCHEMES = new Set([
  "http", "https", "slack", "helm",
  "javascript", "data", "vbscript", "blob", "about", "file", "filesystem",
  "chrome", "chrome-extension", "devtools", "view-source", "edge", "brave", "opera", "vivaldi",
  "ws", "wss", "ftp", "ftps", "smb", "afp", "nfs", "ldap", "ldaps", "ssh", "rlogin", "telnet",
  "search-ms", "ms-msdt", "mhtml", "jar", "shell", "cmd", "powershell", "bash", "sh", "osascript", "applescript",
]);

/**
 * Validate a custom desktop-app protocol URL (`t3://`, `t3-thread://`, `mailto:`, `tel:`,
 * `zoommtg://`, `linear://`, `vscode://`, `figma://`, etc.) that should be handed to the OS.
 * Rejects web URLs, `slack:` (opened as its web page), `helm:`, and
 * dangerous / local-file / code-execution schemes.
 */
export function externalAppUrl(rawUrl: string | undefined): { scheme: string; url: string } | undefined {
  const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!url || url.length > 4096 || /[\u0000-\u001f\u007f]/.test(url) || hasBidiControls(url)) return undefined;
  const match = /^([a-z][a-z0-9+.-]{1,31}):/i.exec(url);
  if (!match) return undefined;
  const scheme = match[1]!.toLowerCase();
  if (BLOCKED_EXTERNAL_SCHEMES.has(scheme)) return undefined;
  try {
    new URL(url);
  } catch {
    return undefined;
  }
  return { scheme, url };
}
