import { z } from "zod";
import { JsonObject, Timestamp } from "./common";
import { TaskId, ThreadId, ThreadLinkId } from "./ids";

/**
 * Generic Chat Links (`thread_links`): attach any external object or event source
 * (GitHub PR, T3 Code thread, Slack thread, generic Hub webhook, URL, or any custom
 * snake_case kind) to a Helm chat thread so updates flow into that chat and wake the
 * canonical AgentRuntime.
 */

export const WELL_KNOWN_THREAD_LINK_KINDS = [
  "github_pr",
  "t3_thread",
  "slack_thread",
  "webhook",
  "url",
] as const;
export type WellKnownThreadLinkKind = (typeof WELL_KNOWN_THREAD_LINK_KINDS)[number];

/** Lowercase identifier allowing well-known kinds plus arbitrary custom event sources / objects. */
export const THREAD_LINK_KIND_REGEX = /^[a-z0-9][a-z0-9_:-]{0,63}$/;
export const ThreadLinkKind = z
  .string()
  .trim()
  .regex(THREAD_LINK_KIND_REGEX, "link kind must match /^[a-z0-9][a-z0-9_:-]{0,63}$/");
export type ThreadLinkKind = WellKnownThreadLinkKind | (string & {});

/** Replicated external object linked to a Helm thread (hydrated with optional pod-local watch metadata). */
export const ThreadLink = z.object({
  id: ThreadLinkId,
  threadId: ThreadId,
  kind: ThreadLinkKind,
  /** Canonical external key, e.g. `owner/repo#5307`, `<srv>:<t3Id>`, `<channel>:<ts>`, a Hub webhook's id, or URL. */
  externalId: z.string().trim().min(1).max(512),
  url: z.string().trim().min(1).max(2048).optional(),
  title: z.string().max(500).default(""),
  status: z.string().trim().min(1).max(64).optional(),
  meta: JsonObject.default({}),
  watchEnabled: z.boolean().default(true),
  createdBy: z.string().min(1).default("owner"),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  /** Soft-delete timestamp for LWW op-log replication. */
  removedAt: Timestamp.optional(),
  /** Pod-local polling watermark hydrated from `thread_link_watch_state` (never replicated). */
  cursor: z.string().optional(),
  /** Pod-local timestamp of the last check hydrated from `thread_link_watch_state`. */
  lastCheckedAt: Timestamp.optional(),
  /** Pod-local error string from the last check hydrated from `thread_link_watch_state`. */
  lastError: z.string().optional(),
});
export type ThreadLink = z.infer<typeof ThreadLink>;

/** Pod-local watcher / webhook dedupe state for one `ThreadLink` (never replicated). */
export const ThreadLinkWatchState = z.object({
  linkId: ThreadLinkId,
  cursor: z.string().optional(),
  seenIds: z.array(z.string()).default([]),
  lastCheckedAt: Timestamp.optional(),
  lastError: z.string().optional(),
});
export type ThreadLinkWatchState = z.infer<typeof ThreadLinkWatchState>;

/** Idempotent upsert input for `threads.links.attach` (restores soft-deleted rows for the same key). */
export const ThreadLinkAttachInput = z.object({
  threadId: ThreadId,
  kind: ThreadLinkKind,
  externalId: z.string().trim().min(1).max(512),
  url: z.string().trim().min(1).max(2048).optional(),
  title: z.string().max(500).optional(),
  status: z.string().trim().min(1).max(64).optional(),
  meta: JsonObject.optional(),
  watchEnabled: z.boolean().optional(),
  createdBy: z.string().trim().min(1).max(120).optional(),
});
export type ThreadLinkAttachInput = z.input<typeof ThreadLinkAttachInput>;

/** Partial update input for `threads.links.update`; `null` clears nullable overrides (`url`, `status`). */
export const ThreadLinkUpdateInput = z
  .object({
    id: ThreadLinkId,
    url: z.string().trim().min(1).max(2048).nullish(),
    title: z.string().max(500).optional(),
    status: z.string().trim().min(1).max(64).nullish(),
    meta: JsonObject.optional(),
    /** When true (default), shallow-merge `meta` into existing metadata; when false, replace it. */
    mergeMeta: z.boolean().optional(),
    watchEnabled: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.url !== undefined ||
      v.title !== undefined ||
      v.status !== undefined ||
      v.meta !== undefined ||
      v.watchEnabled !== undefined,
    { message: "update must change at least one field" },
  );
export type ThreadLinkUpdateInput = z.input<typeof ThreadLinkUpdateInput>;

/** Filter input for `threads.links.list` (supports scoping by `threadId` or union across a `taskId`'s threads). */
export const ThreadLinkListInput = z.object({
  threadId: ThreadId.optional(),
  taskId: TaskId.optional(),
  kind: ThreadLinkKind.optional(),
  externalId: z.string().trim().min(1).max(512).optional(),
  watchEnabled: z.boolean().optional(),
  includeRemoved: z.boolean().default(false),
  limit: z.number().int().min(1).max(500).default(200),
});
export type ThreadLinkListInput = z.input<typeof ThreadLinkListInput>;

/** A thread link was attached, updated, or restored. Topic `thread`. */
export const ThreadLinkUpdatedEvent = z.object({
  type: z.literal("thread.link.updated"),
  link: ThreadLink,
});
export type ThreadLinkUpdatedEvent = z.infer<typeof ThreadLinkUpdatedEvent>;

/** A thread link was soft-removed. Topic `thread`. */
export const ThreadLinkRemovedEvent = z.object({
  type: z.literal("thread.link.removed"),
  linkId: ThreadLinkId,
  threadId: ThreadId,
});
export type ThreadLinkRemovedEvent = z.infer<typeof ThreadLinkRemovedEvent>;

export interface ParsedGithubPrRef {
  repo: string;
  owner: string;
  name: string;
  number: number;
  externalId: string;
  url: string;
}

/**
 * Parse a GitHub pull request URL (`https://github.com/owner/repo/pull/5307[/files]`)
 * or shorthand (`owner/repo#5307`) into a canonical `github_pr` reference.
 */
export function parseGithubPrRef(input: string): ParsedGithubPrRef | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const urlMatch =
    /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:\/.*|[?#].*)?$/i.exec(trimmed);
  const shortMatch = !urlMatch ? /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(trimmed) : null;
  const match = urlMatch ?? shortMatch;
  if (!match) return undefined;
  const owner = match[1]!;
  const name = match[2]!.replace(/\.git$/i, "");
  const number = Number(match[3]);
  if (!name || !Number.isSafeInteger(number) || number < 1) return undefined;
  const repo = `${owner}/${name}`;
  return {
    repo,
    owner,
    name,
    number,
    externalId: `${repo}#${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
  };
}
