import {
  parseGithubPrRef,
  THREAD_LINK_KIND_REGEX,
  type TaskId,
  type Thread,
  type ThreadId,
  type ThreadLink,
  type ThreadLinkAttachInput,
} from "@helm/protocol";
import { textLabel } from "./presentation";

export type ThreadLinkTone = "ok" | "warn" | "bad" | "info" | "quiet";

/** Link kinds reserved for Developer Mode (all other kinds stay visible for every user). */
export const DEV_ONLY_THREAD_LINK_KINDS = new Set<string>(["github_pr", "t3_thread"]);

/** Schemes that must never be interpreted as custom `kind:externalId` links. */
const BLOCKED_CUSTOM_SCHEMES = new Set([
  "javascript",
  "data",
  "vbscript",
  "file",
  "blob",
  "about",
  "mailto",
  "tel",
  "http",
  "https",
]);

/** True when a link kind is gated behind Developer Mode. */
export function isDeveloperOnlyLinkKind(kind: string): boolean {
  return DEV_ONLY_THREAD_LINK_KINDS.has(kind);
}

/** Most recently updated first, with deterministic id tie-breaker. */
export function compareThreadLinks(a: ThreadLink, b: ThreadLink): number {
  return b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);
}

/**
 * Filter active (non-removed) links for the current Developer Mode setting.
 * Hides `github_pr` and `t3_thread` when `!developerMode`; keeps `slack_thread`,
 * `webhook`, `url`, and every custom `kind` visible in all modes.
 */
export function visibleThreadLinks(links: readonly ThreadLink[], developerMode: boolean): ThreadLink[] {
  return links.filter((link) => !link.removedAt && (developerMode || !isDeveloperOnlyLinkKind(link.kind)));
}

/** Active links attached directly to one chat thread, newest first. */
export function linksForThread(
  links: readonly ThreadLink[],
  threadId: ThreadId | string | undefined,
): ThreadLink[] {
  if (!threadId) return [];
  return links.filter((link) => !link.removedAt && link.threadId === threadId).sort(compareThreadLinks);
}

function canonicalLinkKey(link: Pick<ThreadLink, "kind" | "externalId">): string {
  const key = link.kind === "github_pr" ? link.externalId.toLowerCase() : link.externalId;
  return `${link.kind}\u0000${key}`;
}

/** Prefer watched, then newest row when deduplicating the same object across threads of one task. */
function preferLink(a: ThreadLink, b: ThreadLink): ThreadLink {
  if (a.watchEnabled !== b.watchEnabled) return a.watchEnabled ? a : b;
  return compareThreadLinks(a, b) <= 0 ? a : b;
}

/**
 * Union of active links across every thread linked to a task (its primary task thread
 * and any linked side chats). Deduplicates identical `(kind, externalId)` pairs cleanly.
 */
export function linksForTask(
  links: readonly ThreadLink[],
  threads: readonly Pick<Thread, "id" | "taskId">[],
  taskId: TaskId | string | undefined,
  primaryThreadId?: ThreadId | string,
): ThreadLink[] {
  if (!taskId) return [];
  const threadIds = new Set<string>();
  if (primaryThreadId) threadIds.add(primaryThreadId);
  for (const thread of threads) {
    if (thread.taskId === taskId) threadIds.add(thread.id);
  }
  if (!threadIds.size) return [];

  const deduped = new Map<string, ThreadLink>();
  for (const link of links) {
    if (link.removedAt || !threadIds.has(link.threadId)) continue;
    const key = canonicalLinkKey(link);
    const existing = deduped.get(key);
    deduped.set(key, existing ? preferLink(existing, link) : link);
  }
  return [...deduped.values()].sort(compareThreadLinks);
}

export type ParsedLinkAttachInput = Omit<ThreadLinkAttachInput, "threadId">;

function parseHttpUrl(raw: string): URL | undefined {
  if (!/^https?:\/\//i.test(raw)) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function defaultUrlTitle(url: URL): string {
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  const combined = `${url.host}${path}`;
  return combined.length > 120 ? `${combined.slice(0, 117)}…` : combined;
}

/**
 * Parse a quick-attach input string into a `threads.links.attach` payload (without `threadId`).
 * - When `developerMode` is on, auto-detects GitHub PR URLs & `owner/repo#123` refs via `parseGithubPrRef`.
 * - HTTP/HTTPS URLs become `{ kind: "url", externalId, url, title, watchEnabled: false }`.
 * - Custom `kind:externalId` (e.g. `linear_issue:ENG-42`, `webhook:billing`, `slack_thread:C1:1700.1`)
 *   becomes `{ kind, externalId, watchEnabled: true }`.
 */
export function parseLinkAttachInput(raw: string, developerMode = true): ParsedLinkAttachInput | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (developerMode) {
    const pr = parseGithubPrRef(trimmed);
    if (pr) {
      return {
        kind: "github_pr",
        externalId: pr.externalId,
        url: pr.url,
        title: pr.externalId,
        watchEnabled: true,
        meta: { repo: pr.repo, owner: pr.owner, name: pr.name, number: pr.number },
      };
    }
  }

  const httpUrl = parseHttpUrl(trimmed);
  if (httpUrl) {
    return {
      kind: "url",
      externalId: httpUrl.href,
      url: httpUrl.href,
      title: defaultUrlTitle(httpUrl),
      watchEnabled: false,
    };
  }

  const colon = trimmed.indexOf(":");
  if (colon <= 0) return undefined;

  const kind = trimmed.slice(0, colon).trim().toLowerCase();
  const externalId = trimmed.slice(colon + 1).trim();
  if (!externalId || externalId.length > 512) return undefined;
  if (BLOCKED_CUSTOM_SCHEMES.has(kind)) return undefined;
  if (!THREAD_LINK_KIND_REGEX.test(kind)) return undefined;
  if (!developerMode && isDeveloperOnlyLinkKind(kind)) return undefined;

  if (kind === "github_pr") {
    const pr = parseGithubPrRef(externalId);
    if (pr) {
      return {
        kind: "github_pr",
        externalId: pr.externalId,
        url: pr.url,
        title: pr.externalId,
        watchEnabled: true,
        meta: { repo: pr.repo, owner: pr.owner, name: pr.name, number: pr.number },
      };
    }
  }

  if (kind === "url") {
    const parsed = parseHttpUrl(externalId);
    if (!parsed) return undefined;
    return {
      kind: "url",
      externalId: parsed.href,
      url: parsed.href,
      title: defaultUrlTitle(parsed),
      watchEnabled: false,
    };
  }

  return {
    kind,
    externalId,
    watchEnabled: true,
  };
}

/** Human-readable label for a link kind. */
export function threadLinkKindLabel(kind: string): string {
  switch (kind) {
    case "github_pr":
      return "GitHub PR";
    case "t3_thread":
      return "T3 Code";
    case "slack_thread":
      return "Slack";
    case "webhook":
      return "Webhook";
    case "url":
      return "URL";
    default:
      return textLabel(kind.replace(/:/g, " "));
  }
}

/** Human-readable label for a link's optional status field. */
export function threadLinkStatusLabel(status?: string): string | undefined {
  const normalized = status?.trim().toLowerCase();
  if (!normalized) return undefined;
  switch (normalized) {
    case "open":
      return "Open";
    case "draft":
      return "Draft";
    case "merged":
      return "Merged";
    case "closed":
      return "Closed";
    case "watching":
    case "running":
      return "Running";
    case "waiting_input":
      return "Needs input";
    case "completed":
    case "done":
      return "Done";
    case "failed":
    case "error":
      return "Failed";
    case "cancelled":
    case "canceled":
      return "Stopped";
    default:
      return textLabel(normalized);
  }
}

/** Semantic pill/dot tone for a link's status. */
export function threadLinkStateTone(status?: string): ThreadLinkTone {
  const normalized = status?.trim().toLowerCase();
  switch (normalized) {
    case "open":
    case "completed":
    case "done":
    case "passed":
    case "ok":
    case "connected":
      return "ok";
    case "merged":
    case "running":
    case "watching":
      return "info";
    case "waiting_input":
    case "pending":
    case "timed_out":
      return "warn";
    case "closed":
    case "failed":
    case "error":
      return "bad";
    case "draft":
    case "cancelled":
    case "canceled":
    default:
      return "quiet";
  }
}

/** Display title for any thread link chip. */
export function threadLinkDisplayTitle(link: Pick<ThreadLink, "title" | "externalId">): string {
  const trimmed = link.title?.trim();
  return trimmed || link.externalId;
}

/** Upsert a link into an array (or remove it if soft-deleted), keeping newest-first order. */
export function mergeThreadLinks(existing: readonly ThreadLink[], incoming: ThreadLink): ThreadLink[] {
  const without = existing.filter((item) => item.id !== incoming.id);
  if (incoming.removedAt) return without;
  return [incoming, ...without].sort(compareThreadLinks);
}

/** Remove a link by id from an array. */
export function removeThreadLinkById(existing: readonly ThreadLink[], linkId: string): ThreadLink[] {
  return existing.filter((item) => item.id !== linkId);
}
