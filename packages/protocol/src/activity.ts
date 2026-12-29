import { z } from "zod";
import { Timestamp } from "./common";

/**
 * Unified Helm navigation / activity history: every place the owner goes in
 * Helm (Web Apps and their sub-tabs, Browser tabs, Board tasks, agent threads,
 * Inbox, Automations, Clips, Memory, Settings) plus the frontmost OS app when they
 * talk to an agent from outside Helm. Pod-local only (never replicated) and
 * readable by agents through `helm_user_activity`.
 */

export const ActivityKind = z.enum([
  "web_app",
  "browser_tab",
  "board",
  "task",
  "agent",
  "thread",
  "inbox",
  "app",
  "clip",
  "memory",
  "settings",
  "os_app",
]);
export type ActivityKind = z.infer<typeof ActivityKind>;

/** Kinds that are web pages (Web App tabs and Browser tabs). */
export const WEB_ACTIVITY_KINDS: readonly ActivityKind[] = ["web_app", "browser_tab"];
/** Helm's own (non-web) sections. `os_app` is neither web nor Helm. */
export const HELM_ACTIVITY_KINDS: readonly ActivityKind[] = [
  "board", "task", "agent", "thread", "inbox", "app", "clip", "memory", "settings",
];

/** `kind` filter for listing: one kind, every kind, all web pages, or all Helm sections. */
export const ActivityKindFilter = z.union([ActivityKind, z.enum(["all", "web", "helm"])]);
export type ActivityKindFilter = z.infer<typeof ActivityKindFilter>;

export const ActivitySource = z.enum(["desktop", "mobile", "web"]);
export type ActivitySource = z.infer<typeof ActivitySource>;

const ShortText = (max: number) => z.string().max(max);

/** Client-generated visit ids let a later dwell update land on the same row. */
export const ActivityEntryId = z.string().regex(/^[\w-]{1,64}$/);

/** One visit as a client reports it (`id` optional: the pod assigns one). */
export const UserActivityInput = z.object({
  id: ActivityEntryId.optional(),
  /** When the visit started. */
  ts: Timestamp,
  kind: ActivityKind,
  /** Helm section (`app`, `browser`, `board`, `agents`, …) or `os`. */
  section: ShortText(40),
  title: ShortText(300),
  subtitle: ShortText(300).optional(),
  url: ShortText(4096).optional(),
  tabId: z.number().int().optional(),
  appId: ShortText(120).optional(),
  appName: ShortText(120).optional(),
  /** Task / thread / agent / automation / clip id (whatever `kind` refers to). */
  entityId: ShortText(200).optional(),
  projectId: ShortText(120).optional(),
  /** How long the owner stayed (set once they moved on). */
  dwellMs: z.number().int().nonnegative().optional(),
  source: ActivitySource.optional(),
});
export type UserActivityInput = z.infer<typeof UserActivityInput>;

export const UserActivityEntry = UserActivityInput.extend({ id: ActivityEntryId });
export type UserActivityEntry = z.infer<typeof UserActivityEntry>;

/** What the owner is looking at right now (or was, at `capturedAt`). */
export const UserViewContext = z.object({
  capturedAt: Timestamp,
  /** Frontmost non-Helm OS app (only when Helm is not focused). */
  focusedOsApp: ShortText(200).optional(),
  focusedOsWindowTitle: ShortText(500).optional(),
  helmFocused: z.boolean(),
  /** Helm section on screen (the last one, when another app is focused). */
  section: ShortText(40),
  appId: ShortText(120).optional(),
  appName: ShortText(120).optional(),
  tabId: z.number().int().optional(),
  url: ShortText(4096).optional(),
  title: ShortText(300).optional(),
  entityId: ShortText(200).optional(),
  entityTitle: ShortText(300).optional(),
  projectId: ShortText(120).optional(),
  projectName: ShortText(200).optional(),
});
export type UserViewContext = z.infer<typeof UserViewContext>;

export const ACTIVITY_LIST_DEFAULT_LIMIT = 25;
export const ACTIVITY_LIST_MAX_LIMIT = 100;
/** Retention bounds the pod enforces on every write. */
export const ACTIVITY_RETENTION_MAX_ENTRIES = 2000;
export const ACTIVITY_RETENTION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export const ActivityRecordInput = z.object({
  entries: z.array(UserActivityInput).max(200).default([]),
  current: UserViewContext.optional(),
});
export type ActivityRecordInput = z.infer<typeof ActivityRecordInput>;

export const ActivityListInput = z.object({
  limit: z.number().int().min(1).max(ACTIVITY_LIST_MAX_LIMIT).default(ACTIVITY_LIST_DEFAULT_LIMIT),
  /** Only visits that started within the last N minutes. */
  sinceMinutes: z.number().positive().max(ACTIVITY_RETENTION_MAX_AGE_MS / 60_000).optional(),
  kind: ActivityKindFilter.default("all"),
  /** Case-insensitive match on title, subtitle, URL, app name, or entity id. */
  query: z.string().trim().max(200).optional(),
});
export type ActivityListInput = z.input<typeof ActivityListInput>;

export const ActivityListResult = z.object({
  current: UserViewContext.optional(),
  entries: z.array(UserActivityEntry),
});
export type ActivityListResult = z.infer<typeof ActivityListResult>;

/* -------------------------------- helpers -------------------------------- */

/** Query parameter names (normalized: lowercase, letters/digits only) that never get stored. */
const SENSITIVE_PARAMS = new Set([
  "token", "accesstoken", "refreshtoken", "idtoken", "authtoken", "csrftoken", "xsrftoken",
  "code", "authcode", "secret", "clientsecret", "key", "apikey", "accesskey", "privatekey",
  "password", "passwd", "pwd", "pass", "auth", "authorization", "sig", "signature",
  "session", "sessionid", "sessiontoken", "sid", "otp", "jwt", "bearer", "credential", "credentials",
]);
const SENSITIVE_FRAGMENTS = ["token", "secret", "password", "apikey", "signature", "credential"];

/** Whether a query parameter name carries credentials (`access_token`, `X-Amz-Signature`, `api_key`, …). */
export function isSensitiveParam(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!normalized) return false;
  return SENSITIVE_PARAMS.has(normalized) || SENSITIVE_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

/**
 * Drop credentials from a URL before it is stored or shown to an agent:
 * sensitive query parameters (`token`, `access_token`, `code`, `secret`,
 * `key`, `api_key`, `password`, `auth`, `sig`, `session`, …), user:password
 * in the authority, and OAuth-style fragments (`#access_token=…`). Paths and
 * benign parameters (`?tab=orders`, `?id=4821`) are kept. Unparseable input
 * is returned trimmed (and capped) unchanged.
 */
export function sanitizeActivityUrl(raw: string): string {
  const value = raw.trim().slice(0, 4096);
  if (!value) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return value;
  }
  if (url.username || url.password) {
    url.username = "";
    url.password = "";
  }
  // Only rewrite the query when needed: re-serializing normalizes encodings of benign params.
  const sensitive = [...new Set(url.searchParams.keys())].filter(isSensitiveParam);
  for (const name of sensitive) url.searchParams.delete(name);
  if (url.hash.includes("=")) {
    const fragment = new URLSearchParams(url.hash.slice(1));
    let changed = false;
    for (const name of [...new Set(fragment.keys())]) {
      if (isSensitiveParam(name)) {
        fragment.delete(name);
        changed = true;
      }
    }
    if (changed) {
      const rest = fragment.toString();
      url.hash = rest ? `#${rest}` : "";
    }
  }
  let out = url.toString();
  // `new URL("https://a.com/x?")` keeps a dangling `?` / `#` once everything was removed.
  if (out.endsWith("?") || out.endsWith("#")) out = out.slice(0, -1);
  return out;
}

/** Whether an entry of `kind` passes a `kind` filter. */
export function activityKindMatches(kind: ActivityKind, filter: ActivityKindFilter | undefined): boolean {
  if (!filter || filter === "all") return true;
  if (filter === "web") return WEB_ACTIVITY_KINDS.includes(kind);
  if (filter === "helm") return HELM_ACTIVITY_KINDS.includes(kind);
  return kind === filter;
}

/** Concrete kinds a filter expands to. */
export function activityKindsFor(filter: ActivityKindFilter | undefined): ActivityKind[] {
  return ActivityKind.options.filter((kind) => activityKindMatches(kind, filter));
}

/**
 * Identity of "the same place": same kind plus the same entity / tab / URL.
 * Two consecutive visits with the same key coalesce into one entry.
 */
export function activityTargetKey(entry: Pick<UserActivityInput, "kind" | "section" | "entityId" | "tabId" | "url" | "appId" | "subtitle">): string {
  const parts: string[] = [entry.kind];
  if (entry.entityId) parts.push(`e:${entry.entityId}`);
  if (entry.appId) parts.push(`a:${entry.appId}`);
  if (entry.tabId !== undefined) parts.push(`t:${entry.tabId}`);
  if (entry.url) parts.push(`u:${entry.url}`);
  // Section-only views (Board with a project, Settings sub-page) differ by subtitle.
  if (!entry.entityId && entry.tabId === undefined && !entry.url && entry.subtitle) parts.push(`s:${entry.subtitle}`);
  return parts.join("|");
}

/** `15s ago`, `2m ago`, `3h ago`, `2d ago`. */
export function formatActivityAge(agoSec: number): string {
  const sec = Math.max(0, Math.round(agoSec));
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hours = Math.floor(min / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

const quoted = (text: string) => `"${text.replace(/\s+/g, " ").trim()}"`;

/** One readable line for a visit: `Admin — "Order #4821"`, `Task in Work "Fix refund webhook" (T-12)`. */
export function activityLabel(
  entry: Pick<UserActivityInput, "kind" | "title" | "subtitle" | "appName">,
): string {
  const title = entry.title.trim();
  const sub = entry.subtitle?.trim();
  switch (entry.kind) {
    case "web_app":
      return `${entry.appName?.trim() || "Web App"}${title ? ` — ${quoted(title)}` : ""}`;
    case "browser_tab":
      return `Browser${title ? ` — ${quoted(title)}` : ""}`;
    case "task":
      return `Task in Work ${quoted(title || "Untitled")}${sub ? ` (${sub})` : ""}`;
    case "board":
      return `Work${sub ? ` · ${sub}` : ""}`;
    case "thread":
      return `Agent thread ${quoted(title || "Chat")}${sub ? ` with ${sub}` : ""}`;
    case "agent":
      return `Agent ${title || "chat"}${sub ? ` (${sub})` : ""}`;
    case "app":
      return title && title !== "Apps" ? `App ${quoted(title)}` : "Apps";
    case "clip":
      return title && title !== "Clips" ? `Clip ${quoted(title)}` : "Clips";
    case "os_app": {
      const app = entry.appName?.trim();
      return app ? `${app}${title && title !== app ? ` — ${quoted(title)}` : ""}` : title || "Another app";
    }
    default:
      return `${title || entry.kind}${sub ? ` · ${sub}` : ""}`;
  }
}
