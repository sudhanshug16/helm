import type { WebApp } from "@helm/protocol";

export interface RawWebNotification {
  id: string;
  title: string;
  body?: string;
  tag?: string;
  icon?: string;
  silent?: boolean;
  pageUrl: string;
  data?: unknown;
}

export interface DesktopWebNotification {
  id: string;
  tabId: number;
  appId?: string;
  source: "slack" | "web";
  title: string;
  subtitle?: string;
  body: string;
  sender?: string;
  channel?: string;
  isDm?: boolean;
  isMention?: boolean;
  deepLink?: string;
  pageUrl: string;
  receivedAt: string;
}

/** True for `slack://` deep links or any `slack.com` web URL. */
export function isSlackUrl(rawUrl: string): boolean {
  if (/^slack:\/\//i.test(rawUrl.trim())) return true;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "slack.com" || host.endsWith(".slack.com");
  } catch {
    return false;
  }
}

/**
 * Convert a `slack://` desktop deep link into a navigable `https://app.slack.com/...` URL.
 * Supports `slack://channel?team=T…&id=C…&message=…`, `slack://user?team=T…&id=U…`, and `slack://open?team=T…`.
 */
export function convertSlackDeepLink(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!/^slack:\/\//i.test(trimmed)) return undefined;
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
 * Rejects web URLs (handled inside Helm), `slack:` (routed to Slack Web App), `helm:`, and
 * dangerous / local-file / code-execution schemes.
 */
export function externalAppUrl(rawUrl: string | undefined): { scheme: string; url: string } | undefined {
  const url = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!url || url.length > 4096 || /[\u0000-\u001f\u007f]/.test(url)) return undefined;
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

/** Safely test a user-supplied regex pattern against a candidate URL. */
export function testUrlPattern(pattern: string, candidate: string): boolean {
  try {
    return new RegExp(pattern, "i").test(candidate);
  } catch {
    return false;
  }
}

/**
 * Match a clicked or opened URL to one of the user's configured Helm Web Apps.
 * Precedence:
 *   1. Explicit `app.urlPatterns` regex match (against raw URL or converted Slack deep link).
 *   2. Slack `slack://` or `*.slack.com` link matched to a configured Slack Web App.
 *   3. Automatic same-origin match (longest home pathname wins if two apps share an origin).
 */
export function matchWebAppForUrl(
  rawUrl: string,
  apps: readonly Pick<WebApp, "id" | "url" | "urlPatterns">[],
): { appId: string; url: string } | undefined {
  const converted = convertSlackDeepLink(rawUrl);
  const targetUrl = converted ?? rawUrl.trim();
  if (!/^https?:\/\//i.test(targetUrl)) return undefined;

  for (const app of apps) {
    if (!app.urlPatterns?.length) continue;
    for (const pattern of app.urlPatterns) {
      if (testUrlPattern(pattern, rawUrl) || (converted && testUrlPattern(pattern, converted))) {
        return { appId: app.id, url: targetUrl };
      }
    }
  }

  if (isSlackUrl(rawUrl) || isSlackUrl(targetUrl)) {
    const slackApp = apps.find((app) => isSlackUrl(app.url));
    if (slackApp) return { appId: slackApp.id, url: targetUrl };
  }

  let target: URL;
  try { target = new URL(targetUrl); } catch { return undefined; }

  let best: { appId: string; pathLen: number } | undefined;
  for (const app of apps) {
    let home: URL;
    try { home = new URL(app.url); } catch { continue; }
    if (home.origin !== target.origin) continue;
    const homePath = home.pathname.replace(/\/+$/, "") || "/";
    const targetPath = target.pathname.replace(/\/+$/, "") || "/";
    const prefixMatch = homePath === "/" || targetPath === homePath || targetPath.startsWith(`${homePath}/`);
    const score = prefixMatch ? homePath.length + 1 : 0;
    if (!best || score > best.pathLen) best = { appId: app.id, pathLen: score };
  }
  return best ? { appId: best.appId, url: targetUrl } : undefined;
}

/** True when a Web App tab has navigated away from its configured home URL. */
export function isAwayFromHome(tabUrl: string | undefined, homeUrl: string): boolean {
  if (!tabUrl || !/^https?:\/\//i.test(tabUrl)) return false;
  try {
    const current = new URL(tabUrl);
    const home = new URL(homeUrl);
    if (current.origin !== home.origin) return true;
    const curPath = current.pathname.replace(/\/+$/, "") || "/";
    const homePath = home.pathname.replace(/\/+$/, "") || "/";
    if (curPath !== homePath) return true;
    if (current.search !== home.search) return true;
    return false;
  } catch {
    return false;
  }
}

function slackTeamFromUrl(rawUrl: string): string | undefined {
  try {
    const match = new URL(rawUrl).pathname.match(/\/client\/(T[A-Z0-9]+)/i);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function extractSlackDeepLink(raw: RawWebNotification): string | undefined {
  const data = raw.data && typeof raw.data === "object" ? raw.data as Record<string, unknown> : undefined;
  const directCandidates = [data?.url, data?.link, data?.deepLink, data?.permalink].filter((v): v is string => typeof v === "string" && !!v.trim());
  for (const candidate of directCandidates) {
    const converted = convertSlackDeepLink(candidate);
    if (converted) return converted;
    if (/^https?:\/\/[^/]*slack\.com\//i.test(candidate)) return candidate;
  }

  const team = (typeof data?.team === "string" && data.team)
    || (typeof data?.team_id === "string" && data.team_id)
    || slackTeamFromUrl(raw.pageUrl);
  const channel = (typeof data?.channel === "string" && data.channel)
    || (typeof data?.channel_id === "string" && data.channel_id)
    || raw.tag?.match(/\b([CDG][A-Z0-9]{8,})\b/)?.[1];
  const ts = (typeof data?.ts === "string" && data.ts)
    || (typeof data?.message_ts === "string" && data.message_ts)
    || raw.tag?.match(/\b(\d{10}\.\d{6})\b/)?.[1];

  if (channel && ts) {
    return `https://app.slack.com/archives/${encodeURIComponent(channel)}/p${encodeURIComponent(ts.replace(/\./g, ""))}`;
  }
  if (team && channel) {
    return `https://app.slack.com/client/${encodeURIComponent(team)}/${encodeURIComponent(channel)}`;
  }
  if (channel) {
    return `https://app.slack.com/archives/${encodeURIComponent(channel)}`;
  }
  return undefined;
}

/**
 * Parse a browser notification from Slack (or any Web App) into structured metadata
 * so Helm can resurface it cleanly, extract deep links, and track unread badges.
 */
export function parseWebNotification(
  raw: RawWebNotification,
  context: { tabId: number; appId?: string; appName?: string; receivedAt?: string },
): DesktopWebNotification {
  const title = raw.title.trim() || context.appName || "Notification";
  const body = (raw.body ?? "").trim();
  const receivedAt = context.receivedAt ?? new Date().toISOString();
  const isSlack = isSlackUrl(raw.pageUrl) || (raw.tag ? /slack/i.test(raw.tag) : false);

  if (!isSlack) {
    return {
      id: raw.id,
      tabId: context.tabId,
      ...(context.appId && { appId: context.appId }),
      source: "web",
      title,
      ...(context.appName && context.appName !== title && { subtitle: context.appName }),
      body,
      pageUrl: raw.pageUrl,
      receivedAt,
    };
  }

  let sender: string | undefined;
  let channel: string | undefined;
  let isDm = false;

  const data = raw.data && typeof raw.data === "object" ? raw.data as Record<string, unknown> : undefined;
  const slackChannelId = (typeof data?.channel === "string" && data.channel)
    || (typeof data?.channel_id === "string" && data.channel_id)
    || raw.tag?.match(/\b([CDG][A-Z0-9]{8,})\b/)?.[1];
  const isKnownNonDmChannel = !!slackChannelId && /^[CG]/i.test(slackChannelId);
  const isKnownDmChannel = !!slackChannelId && /^D/i.test(slackChannelId);

  const inChanMatch = title.match(/^(?:New message from\s+)?(.+?)\s+in\s+(#[\w.-]+|🔒\s*[\w.-]+|[\w.-]+)(?:\s*\([^)]*\))?(?:\s*[—–-]\s*Slack)?$/i);
  const parenChanMatch = title.match(/^(.+?)\s*\((#[\w.-]+)\)$/);
  const newMsgInChanMatch = title.match(/^New message in\s+(.+?)(?:\s*\([^)]*\))?(?:\s*[—–-]\s*Slack)?$/i);
  const hashChanOnlyMatch = title.match(/^(#[\w.-]+)(?:\s*\([^)]*\))?(?:\s*[—–-]\s*.+)?$/);
  const dmMatch = title.match(/^New (?:direct )?message from (.+)$/i);

  if (inChanMatch && !/^New message in\b/i.test(title)) {
    sender = inChanMatch[1]!.trim();
    channel = inChanMatch[2]!.trim();
  } else if (parenChanMatch) {
    sender = parenChanMatch[1]!.trim();
    channel = parenChanMatch[2]!.trim();
  } else if (newMsgInChanMatch) {
    channel = newMsgInChanMatch[1]!.trim();
  } else if (hashChanOnlyMatch) {
    channel = hashChanOnlyMatch[1]!.trim();
  } else if (dmMatch && !isKnownNonDmChannel) {
    sender = dmMatch[1]!.trim();
    isDm = true;
  } else {
    sender = title.replace(/\s*[—–-]\s*Slack$/i, "").trim() || undefined;
    isDm = isKnownDmChannel;
  }

  const isMention = /\bmentioned you\b|@(?:channel|here|everyone)\b/i.test(`${title} ${body}`);
  const deepLink = extractSlackDeepLink(raw);
  const subtitle = channel ? `Slack · ${channel}` : isDm ? "Slack · Direct message" : "Slack";

  return {
    id: raw.id,
    tabId: context.tabId,
    ...(context.appId && { appId: context.appId }),
    source: "slack",
    title: sender && channel ? `${sender} in ${channel}` : sender ?? channel ?? title,
    subtitle,
    body,
    ...(sender && { sender }),
    ...(channel && { channel }),
    ...(isDm && { isDm: true }),
    ...(isMention && { isMention: true }),
    ...(deepLink && { deepLink }),
    pageUrl: raw.pageUrl,
    receivedAt,
  };
}

export interface WebAppBadge {
  count: number;
  hasDot: boolean;
}

const VALID_BADGE_COUNT = (n: number): boolean => Number.isFinite(n) && n > 0 && n <= 9999 && !(n >= 1900 && n <= 2100);

/**
 * Extract live unread count or unread-dot indicator from a Web App's document title.
 * Handles Slack (`* Slack`, `! Slack`, `(3) Slack | ...`, `Slack | 5 new items`),
 * Gmail (`Inbox (42) - you@gmail.com - Gmail`), Linear/WhatsApp (`(12) WhatsApp`), and `[7] App`.
 */
export function parseBadgeFromTitle(title: string): WebAppBadge {
  const trimmed = title.trim();
  if (!trimmed) return { count: 0, hasDot: false };

  // 1. Leading counter: "(3) Slack", "[12] Linear", "(99+) WhatsApp"
  const leading = trimmed.match(/^\s*[([（]\s*(\d+)\+?\s*[)\]）]/);
  if (leading) {
    const n = Number(leading[1]);
    if (VALID_BADGE_COUNT(n)) return { count: n, hasDot: false };
  }

  // 2. Gmail / Slack / web counter inside title: "Inbox (42) - Gmail", "Slack (5)", "3 new items"
  const inboxOrParen = trimmed.match(/\b(?:inbox|unread|messages?|notifications?)\s*\(\s*(\d+)\+?\s*\)/i)
    ?? trimmed.match(/\(\s*(\d+)\+?\s*\)\s*$/);
  if (inboxOrParen) {
    const n = Number(inboxOrParen[1]);
    if (VALID_BADGE_COUNT(n)) return { count: n, hasDot: false };
  }

  const newItems = trimmed.match(/[|—–-]\s*(\d+)\+?\s+new\s+(?:item|message|notification)s?\b/i);
  if (newItems) {
    const n = Number(newItems[1]);
    if (VALID_BADGE_COUNT(n)) return { count: n, hasDot: false };
  }

  // 3. Unread dot / asterisk / bang prefix used by Slack & web apps: "* Slack", "• Slack", "! Slack", "🔴 Slack"
  if (/^(?:[*•●◦!🔴🔵🟠]\s+|\[!\])/.test(trimmed)) {
    return { count: 0, hasDot: true };
  }

  return { count: 0, hasDot: false };
}

/** Compact label for OS status bar (macOS menu bar title) and sidebar pills. */
export function formatBadgeCount(count: number, hasDot: boolean): string {
  if (count > 99) return "99+";
  if (count > 0) return String(Math.floor(count));
  return hasDot ? "•" : "";
}
