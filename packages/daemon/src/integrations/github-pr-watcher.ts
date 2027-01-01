import type { HelmCore } from "@helm/core";
import {
  canTransitionTask,
  DEFAULT_GITHUB_TOKEN_REF,
  GITHUB_INTEGRATION_SETTING_KEY,
  GithubIntegrationConfig,
  mergeGithubIntegrationConfig,
  parseGithubPrRef,
  type GithubAuthMode,
  type GithubAuthSource,
  type GithubIntegrationConfigPatch,
  type GithubIntegrationStatus,
  type Task,
  type TaskPRInfo,
  type TaskStatus,
  type ThreadId,
  type ThreadLink,
} from "@helm/protocol";
import { parseCodexReviewState } from "../events/connectors/github";
import { redactSecrets } from "../hub/client";
import type { SecretStore } from "../secrets";
import type { TriggerEvent, TriggerEvents } from "../triggers/events";
import { errorMessage, type Logger } from "../util/log";

type Raw = Record<string, unknown>;

const OPEN_TASK_STATUSES = [
  "backlog",
  "working",
  "needs_decision",
  "blocked",
  "in_review",
  "parked",
  "ready",
] as const satisfies readonly TaskStatus[];

const MAX_BODY_CHARS = 6_000;
const GITHUB_API_TIMEOUT_MS = 15_000;
const GH_CLI_TIMEOUT_MS = 5_000;

export type GithubPrInboundEvent =
  | {
      kind: "issue_comment";
      key: string;
      repo: string;
      prNumber: number;
      author: string;
      body: string;
      url?: string;
      createdAt?: string;
    }
  | {
      kind: "review_comment";
      key: string;
      repo: string;
      prNumber: number;
      author: string;
      body: string;
      path?: string;
      line?: number;
      commitId?: string;
      url?: string;
      createdAt?: string;
    }
  | {
      kind: "review";
      key: string;
      repo: string;
      prNumber: number;
      author: string;
      state: string;
      body: string;
      commitId?: string;
      url?: string;
      submittedAt?: string;
    }
  | {
      kind: "pr_merged";
      key: string;
      repo: string;
      prNumber: number;
      title?: string;
      url?: string;
      mergedBy?: string;
      mergeCommitSha?: string;
      headSha?: string;
      baseRef?: string;
      mergedAt?: string;
    }
  | {
      kind: "pr_state";
      repo: string;
      prNumber: number;
      status: "open" | "draft" | "closed";
      title?: string;
      url?: string;
      headSha?: string;
    };

export interface DeliverGithubPrEventsOptions {
  core: HelmCore;
  /** Tells the linked chats. */
  chats: Pick<TriggerEvents, "tell" | "told" | "toldChats" | "hasTurn" | "wokenChats">;
  events: readonly GithubPrInboundEvent[];
  config?: GithubIntegrationConfig;
  selfLogin?: string;
  reviewerLogin?: string;
  logger?: Logger;
  /** The chat links this is for, when not all of them. */
  only?: (link: ThreadLink) => boolean;
  /** The chats that have it from a trigger. They are not told again. */
  said?: ReadonlySet<ThreadId>;
}

export interface DeliverGithubPrEventsResult {
  delivered: number;
  merged: number;
  shippedTaskIds: string[];
  updatedLinkIds: string[];
  /** The chats that have the message, also those that had it before. */
  /** Thread ids that were woken (a turn was started or already exists for this event). */
  wokenThreadIds: ThreadId[];
  notifiedThreadIds: ThreadId[];
  runIds: string[];
}

export interface GithubAuthResolution {
  token?: string;
  authSource: GithubAuthSource;
}

export interface GithubTestConnectionResult {
  ok: boolean;
  authSource: GithubAuthSource;
  login?: string;
  error?: string;
}

export interface GithubPrWatcherOptions {
  core: HelmCore;
  secrets: Pick<SecretStore, "resolveRef" | "set" | "delete">;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  logger?: Logger;
  chats: DeliverGithubPrEventsOptions["chats"];
  /** Whether this pod polls. */
  leads: () => boolean;
  /** Reviewer login used to detect automated `codex-review-state:v1` markers. */
  reviewerLogin?: () => string | undefined;
  /** Override GitHub REST API base URL (tests). */
  apiBaseUrl?: string;
  /** Injectable `gh auth token` reader (tests; clean CI never relies on host `gh` login). */
  readGhToken?: () => Promise<string | undefined>;
}

const asRecord = (v: unknown): Raw | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : undefined;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

const posInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;

/** Read the saved `integration.github` synced setting (falling back cleanly to defaults). */
export function getGithubIntegrationConfig(core: Pick<HelmCore, "settings">): GithubIntegrationConfig {
  const raw = core.settings.get<unknown>(GITHUB_INTEGRATION_SETTING_KEY, undefined);
  const parsed = GithubIntegrationConfig.safeParse(raw ?? {});
  return parsed.success ? parsed.data : GithubIntegrationConfig.parse({});
}

/**
 * Normalize a GitHub webhook event (`pull_request`, `issue_comment`, `pull_request_review_comment`,
 * `pull_request_review`) into canonical `GithubPrInboundEvent` items for `deliverGithubPrEvents`.
 */
export function extractGithubPrEventsFromWebhook(
  eventName: string,
  payload: Raw,
  delivery?: string,
): GithubPrInboundEvent[] {
  const kind = eventName.trim().toLowerCase();
  const repo = str(asRecord(payload.repository)?.full_name);
  if (!repo) return [];
  const action = str(payload.action)?.toLowerCase() ?? "";

  if (kind === "issue_comment") {
    if (action && action !== "created") return [];
    const issue = asRecord(payload.issue);
    const prNumber = posInt(issue?.number);
    if (!issue?.pull_request || !prNumber) return [];
    const comment = asRecord(payload.comment);
    if (!comment) return [];
    const id = comment.id ?? delivery;
    if (id === undefined || id === null || String(id).trim() === "") return [];
    return [
      {
        kind: "issue_comment",
        key: `ic:${String(id)}`,
        repo,
        prNumber,
        author: str(asRecord(comment.user)?.login) ?? str(asRecord(payload.sender)?.login) ?? "unknown",
        body: typeof comment.body === "string" ? comment.body : "",
        url: str(comment.html_url),
        createdAt: str(comment.created_at),
      },
    ];
  }

  if (kind === "pull_request_review_comment") {
    if (action && action !== "created") return [];
    const pr = asRecord(payload.pull_request);
    const prNumber = posInt(pr?.number);
    const comment = asRecord(payload.comment);
    if (!prNumber || !comment) return [];
    const id = comment.id ?? delivery;
    if (id === undefined || id === null || String(id).trim() === "") return [];
    return [
      {
        kind: "review_comment",
        key: `rc:${String(id)}`,
        repo,
        prNumber,
        author: str(asRecord(comment.user)?.login) ?? str(asRecord(payload.sender)?.login) ?? "unknown",
        body: typeof comment.body === "string" ? comment.body : "",
        path: str(comment.path),
        line: posInt(comment.line) ?? posInt(comment.original_line),
        commitId: str(comment.commit_id),
        url: str(comment.html_url),
        createdAt: str(comment.created_at),
      },
    ];
  }

  if (kind === "pull_request_review") {
    if (action && action !== "submitted") return [];
    const pr = asRecord(payload.pull_request);
    const prNumber = posInt(pr?.number);
    const review = asRecord(payload.review);
    if (!prNumber || !review) return [];
    const id = review.id ?? delivery;
    if (id === undefined || id === null || String(id).trim() === "") return [];
    return [
      {
        kind: "review",
        key: `rv:${String(id)}`,
        repo,
        prNumber,
        author: str(asRecord(review.user)?.login) ?? str(asRecord(payload.sender)?.login) ?? "unknown",
        state: str(review.state) ?? "commented",
        body: typeof review.body === "string" ? review.body : "",
        commitId: str(review.commit_id),
        url: str(review.html_url),
        submittedAt: str(review.submitted_at),
      },
    ];
  }

  if (kind === "pull_request") {
    const pr = asRecord(payload.pull_request);
    const prNumber = posInt(pr?.number);
    if (!prNumber || !pr) return [];
    const headSha = str(asRecord(pr.head)?.sha);
    const url = str(pr.html_url) ?? `https://github.com/${repo}/pull/${prNumber}`;
    const title = str(pr.title);

    if (action === "closed" && pr.merged === true) {
      return [
        {
          kind: "pr_merged",
          key: `pr_merged:${prNumber}`,
          repo,
          prNumber,
          title,
          url,
          mergedBy: str(asRecord(pr.merged_by)?.login) ?? str(asRecord(payload.sender)?.login),
          mergeCommitSha: str(pr.merge_commit_sha),
          headSha,
          baseRef: str(asRecord(pr.base)?.ref),
          mergedAt: str(pr.merged_at),
        },
      ];
    }

    if (
      ["opened", "reopened", "edited", "synchronize", "ready_for_review", "converted_to_draft", "closed"].includes(
        action,
      )
    ) {
      const state = str(pr.state)?.toLowerCase();
      const status: "open" | "draft" | "closed" =
        action === "closed" || state === "closed" ? "closed" : pr.draft === true ? "draft" : "open";
      return [
        {
          kind: "pr_state",
          repo,
          prNumber,
          status,
          title,
          url,
          headSha,
        },
      ];
    }
  }

  return [];
}

function clipBody(body: string): string {
  const trimmed = body.trim();
  if (trimmed.length <= MAX_BODY_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_BODY_CHARS)}…`;
}

function formatGithubPrMessage(ev: ChatEvent): string {
  const ref = `${ev.repo}#${ev.prNumber}`;
  const urlLine = ev.url ? `\n\n${ev.url}` : "";

  if (ev.kind === "pr_merged") {
    const titlePart = ev.title ? ` ("${ev.title}")` : "";
    const byPart = ev.mergedBy ? ` by @${ev.mergedBy}` : "";
    const basePart = ev.baseRef ? ` into ${ev.baseRef}` : "";
    return `GitHub PR ${ref}${titlePart} was merged${byPart}${basePart}.${urlLine}`;
  }

  if (ev.kind === "issue_comment") {
    return `GitHub PR comment on ${ref} by @${ev.author}:\n\n${clipBody(ev.body)}${urlLine}`;
  }

  if (ev.kind === "review_comment") {
    const loc = ev.path ? ` (${ev.path}${ev.line ? `:${ev.line}` : ""})` : "";
    return `GitHub PR review comment on ${ref} by @${ev.author}${loc}:\n\n${clipBody(ev.body)}${urlLine}`;
  }

  const state = ev.state.toLowerCase();
  const bodyText = clipBody(ev.body);
  return `GitHub PR review (${state}) on ${ref} by @${ev.author}${bodyText ? `:\n\n${bodyText}` : "."}${urlLine}`;
}

type ChatEvent = Exclude<GithubPrInboundEvent, { kind: "pr_state" }>;

const CHAT_TOPICS: Record<ChatEvent["kind"], string> = {
  issue_comment: "github.issue_comment.created", review_comment: "github.pull_request_review_comment.created",
  review: "github.pull_request_review.submitted", pr_merged: "github.pull_request.merged",
};

/** The same for one that came as a webhook and one that was polled, on every computer. */
function chatEvent(core: HelmCore, ev: ChatEvent): TriggerEvent {
  const at = ev.kind === "review" ? ev.submittedAt : ev.kind === "pr_merged" ? ev.mergedAt : ev.createdAt;
  return {
    key: chatKey(ev.key), topic: CHAT_TOPICS[ev.kind], about: ev.repo, at: at ?? core.clock().toISOString(),
    author: { type: "system", id: "github-pr-watcher", name: "GitHub" }, text: formatGithubPrMessage(ev),
  };
}

const chatKey = (key: string): string => `github:${key}`;

function tasksForPrCaseInsensitive(core: HelmCore, repo: string, prNumber: number): Task[] {
  const repoLower = repo.toLowerCase();
  return core
    .listTasks({ status: [...OPEN_TASK_STATUSES, "shipped"], limit: 500 })
    .items.filter((t) => t.pr && t.pr.repo.toLowerCase() === repoLower && t.pr.number === prNumber);
}

function patchTaskPr(core: HelmCore, task: Task, patch: Partial<TaskPRInfo>, label?: string): void {
  if (!task.pr) return;
  const next = { ...task.pr, ...patch };
  if (JSON.stringify(next) === JSON.stringify(task.pr)) return;
  core.updateTask(task.id, { pr: next }, "github");
  if (label) {
    core.addBreadcrumb({
      taskId: task.id,
      kind: "review_completed",
      label,
      actorId: "github",
    });
  }
}

export function shipTaskOnMerge(core: HelmCore, taskId: string, prNumber: number, mergedAt: string | undefined): boolean {
  const fresh = core.tasks.get(taskId);
  if (!fresh || fresh.status === "shipped" || fresh.status === "archived") return false;
  // Shipped by this merge once and opened again since. A computer that catches up must not close it again.
  if (fresh.shippedAt && mergedAt && Date.parse(fresh.shippedAt) >= Date.parse(mergedAt)) return false;
  const note = `PR #${prNumber} merged`;
  if (canTransitionTask(fresh.status, "shipped")) {
    core.moveTaskStatus(fresh.id, "shipped", "github", note);
    return true;
  }
  if (fresh.status === "working") {
    core.moveTaskStatus(fresh.id, "ready", "github", note);
    core.moveTaskStatus(fresh.id, "shipped", "github", note);
    return true;
  }
  return false;
}

/**
 * What happens on pull requests, for the chats and tasks that are linked to them, from the webhooks of the owner's Hub
 * (`GithubConnector.handleEvent`) and from polling (`GithubPrWatcher.pollNow`).
 *
 * Both name a comment, a review or a merge by the same key, so a chat is told once, whichever way it came and whichever
 * computer heard it.
 */
export function deliverGithubPrEvents(opts: DeliverGithubPrEventsOptions): DeliverGithubPrEventsResult {
  const { core, chats, logger } = opts;
  const config = opts.config ?? getGithubIntegrationConfig(core);
  const ignoredLogins = new Set(config.ignoreLogins.map((l) => l.trim().toLowerCase()).filter(Boolean));
  const selfLoginLower = config.ignoreSelf ? opts.selfLogin?.trim().toLowerCase() : undefined;
  const reviewerLower = opts.reviewerLogin?.trim().toLowerCase();

  const shippedTaskIds = new Set<string>();
  const updatedLinkIds = new Set<string>();
  const notifiedThreadIds = new Set<ThreadId>();
  const wokenThreadIds = new Set<ThreadId>();
  const runIds: string[] = [];
  let delivered = 0;
  let merged = 0;

  /** The chats that have the event at hand from a link, also from one that is gone by now. */
  let told = new Set<ThreadId>();
  const has = (link: ThreadLink, ev: ChatEvent) => core.threadLinks.hasSeen(link.id, ev.key) || told.has(link.threadId);
  /** When it throws, the event is not done: it comes again, and the chats that have it are not told twice. */
  const tell = (link: ThreadLink, ev: ChatEvent, wake: boolean) => {
    const runId = chats.tell(link, chatEvent(core, ev), wake);
    core.threadLinks.markSeen(link.id, [ev.key]);
    delivered++;
    told.add(link.threadId);
    notifiedThreadIds.add(link.threadId);
    if (runId) {
      wokenThreadIds.add(link.threadId);
      runIds.push(runId);
    }
  };

  const filterScope = (links: ThreadLink[]): ThreadLink[] =>
    opts.only ? links.filter(opts.only) : links;

  for (const ev of opts.events) {
    const externalId = `${ev.repo}#${ev.prNumber}`;

    if (ev.kind === "pr_state") {
      const links = filterScope(core.threadLinks.list({ kind: "github_pr", externalId, limit: 200 }));
      for (const link of links) {
        const metaPatch: Record<string, unknown> = {
          repo: ev.repo,
          number: ev.prNumber,
          ...(ev.headSha ? { headSha: ev.headSha } : {}),
        };
        try {
          core.updateThreadLink(link.id, {
            status: ev.status,
            ...(ev.title && (!link.title || link.title !== ev.title) ? { title: ev.title } : {}),
            ...(!link.url && ev.url ? { url: ev.url } : {}),
            meta: metaPatch,
          });
          updatedLinkIds.add(link.id);
        } catch (e) {
          logger?.warn("could not update github_pr thread link state", {
            area: "github",
            linkId: link.id,
            error: errorMessage(e),
          });
        }
      }
      continue;
    }

    told = chats.toldChats("github_pr", externalId, chatKey(ev.key));
    for (const id of told) notifiedThreadIds.add(id);
    for (const id of chats.wokenChats("github_pr", externalId, chatKey(ev.key))) wokenThreadIds.add(id);

    if (ev.kind === "pr_merged") {
      const links = filterScope(core.threadLinks.list({ kind: "github_pr", externalId, limit: 200 }));
      // Snapshot pre-ship link + thread state BEFORE `moveTaskStatus(..., "shipped")` can auto-archive side chats.
      const snapshots = links.map((link) => {
        const thread = core.getThread(link.threadId);
        return {
          link,
          wasWatched: link.watchEnabled,
          wasActiveThread: thread?.status === "active",
          taskId: thread?.taskId,
        };
      });

      // Before the link says that it is merged, after which nobody tells it, and before the task ships, which puts side chats away.
      for (const { link, wasWatched, wasActiveThread } of snapshots) {
        if (chats.told(link, chatKey(ev.key))) {
          // Half-synced: the message reached this computer without its turn; write the missing turn when wakeOnMerge is on.
          if (config.wakeOnMerge && !chats.hasTurn(link, chatKey(ev.key))) {
            const runId = chats.tell(link, chatEvent(core, ev), true);
            if (runId) {
              wokenThreadIds.add(link.threadId);
              runIds.push(runId);
            }
          }
          continue;
        }
        if (has(link, ev)) continue;
        if (wasWatched && wasActiveThread && !opts.said?.has(link.threadId)) tell(link, ev, config.wakeOnMerge);
      }

      for (const { link } of snapshots) {
        try {
          core.updateThreadLink(link.id, {
            status: "merged",
            watchEnabled: false,
            ...(ev.title ? { title: ev.title } : {}),
            ...(!link.url && ev.url ? { url: ev.url } : {}),
            meta: {
              repo: ev.repo,
              number: ev.prNumber,
              merged: true,
              ...(ev.mergedBy ? { mergedBy: ev.mergedBy } : {}),
              ...(ev.mergedAt ? { mergedAt: ev.mergedAt } : {}),
              ...(ev.mergeCommitSha ? { mergeCommitSha: ev.mergeCommitSha } : {}),
              ...(ev.headSha ? { headSha: ev.headSha } : {}),
            },
          });
          updatedLinkIds.add(link.id);
          merged++;
        } catch (e) {
          logger?.warn("could not mark github_pr thread link merged", {
            area: "github",
            linkId: link.id,
            error: errorMessage(e),
          });
        }
      }

      if (config.autoShipOnMerge) {
        const candidateTaskIds = new Set<string>();
        for (const s of snapshots) {
          if (s.taskId) candidateTaskIds.add(s.taskId);
        }
        for (const task of tasksForPrCaseInsensitive(core, ev.repo, ev.prNumber)) {
          candidateTaskIds.add(task.id);
        }
        for (const taskId of candidateTaskIds) {
          try {
            if (shipTaskOnMerge(core, taskId, ev.prNumber, ev.mergedAt)) {
              shippedTaskIds.add(taskId);
            }
          } catch (e) {
            logger?.warn("could not auto-ship task on PR merge", {
              area: "github",
              taskId,
              externalId,
              error: errorMessage(e),
            });
          }
        }
      }
      continue;
    }

    // Comment or review event.
    if (ev.kind === "issue_comment" && !config.watchIssueComments) continue;
    if (ev.kind === "review_comment" && !config.watchReviewComments) continue;
    if (ev.kind === "review" && !config.watchReviews) continue;

    // GitHub emits an empty `COMMENTED` review wrapper alongside inline review comments; skip noise.
    if (ev.kind === "review" && ev.state.toLowerCase() === "commented" && !ev.body.trim()) continue;

    const authorLower = ev.author.trim().toLowerCase();

    // Keep task.pr automated review state (`codexClean`) and `headSha` synchronized when reviewer matches.
    if (reviewerLower && authorLower === reviewerLower) {
      const state = parseCodexReviewState(ev.body);
      if (state) {
        for (const task of tasksForPrCaseInsensitive(core, ev.repo, ev.prNumber)) {
          if (!task.pr?.headSha?.startsWith(state.headSha)) continue;
          patchTaskPr(
            core,
            task,
            { codexReviewSha: task.pr.headSha, codexClean: state.clean },
            `Automated review ${state.clean ? "clean" : "has blocking findings"} @ ${state.headSha.slice(0, 7)}`,
          );
        }
      }
    }

    const watchedLinks = filterScope(core.threadLinks.findWatchedByKind("github_pr", externalId));
    if (!watchedLinks.length) continue;

    const isSelfOrIgnored =
      Boolean(selfLoginLower && authorLower === selfLoginLower) ||
      Boolean(authorLower && ignoredLogins.has(authorLower));

    for (const link of watchedLinks) {
      if (chats.told(link, chatKey(ev.key))) {
        // Half-synced: complete the missing turn when autoWake is on.
        if (config.autoWake && !chats.hasTurn(link, chatKey(ev.key))) {
          const runId = chats.tell(link, chatEvent(core, ev), true);
          if (runId) {
            wokenThreadIds.add(link.threadId);
            runIds.push(runId);
          }
        }
        continue;
      }
      if (has(link, ev)) continue;
      if (opts.said?.has(link.threadId)) continue;
      if (isSelfOrIgnored) {
        core.threadLinks.markSeen(link.id, [ev.key]);
        continue;
      }
      if (ev.kind !== "issue_comment" && ev.commitId) {
        try {
          core.updateThreadLink(link.id, { meta: { headSha: ev.commitId } });
          updatedLinkIds.add(link.id);
        } catch {
          // best-effort metadata sync
        }
      }
      tell(link, ev, config.autoWake);
    }
  }

  return {
    delivered,
    merged,
    shippedTaskIds: [...shippedTaskIds],
    updatedLinkIds: [...updatedLinkIds],
    wokenThreadIds: [...wokenThreadIds],
    notifiedThreadIds: [...notifiedThreadIds],
    runIds,
  };
}

/** Read a token from local `gh auth token`, returning `undefined` on any missing CLI / auth error. */
async function defaultReadGhToken(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  // Clean environments with no PATH (e.g. isolated tests) should not fall back to host shell state.
  if (!env.PATH) return undefined;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    proc = Bun.spawn(["gh", "auth", "token"], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      env: env as Record<string, string>,
    });
    const exited = await Promise.race([
      proc.exited,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), GH_CLI_TIMEOUT_MS);
      }),
    ]);
    if (exited === "timeout") {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      return undefined;
    }
    if (exited !== 0) return undefined;
    const out = proc.stdout && typeof proc.stdout !== "number" ? await new Response(proc.stdout).text() : "";
    const token = out.trim();
    return token || undefined;
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The owner's GitHub account, and polling for the pull requests that chats are linked to, where a repository has no
 * webhook: with a PAT, `GITHUB_TOKEN`/`GH_TOKEN`, or the login of the local `gh`.
 */
export class GithubPrWatcher {
  private readonly fetchImpl: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly apiBase: string;
  private readonly readGhToken: () => Promise<string | undefined>;
  private running = false;
  private pollTimer?: ReturnType<typeof setInterval>;
  private polling?: Promise<{ checked: number; delivered: number; status?: GithubIntegrationStatus }>;
  private cachedLogin?: string;
  private lastPollAt?: string;
  private lastError?: string;

  constructor(private readonly deps: GithubPrWatcherOptions) {
    this.fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.env = deps.env ?? process.env;
    this.apiBase = (deps.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.readGhToken = deps.readGhToken ?? (() => defaultReadGhToken(this.env));
  }

  getConfig(): GithubIntegrationConfig {
    return getGithubIntegrationConfig(this.deps.core);
  }

  async setConfig(
    patch: GithubIntegrationConfigPatch,
    pat?: string | null,
  ): Promise<{ config: GithubIntegrationConfig; status: GithubIntegrationStatus }> {
    const current = this.getConfig();
    let next = mergeGithubIntegrationConfig(current, patch);
    if (pat !== undefined) {
      const ref = next.tokenRef ?? DEFAULT_GITHUB_TOKEN_REF;
      const secretName = ref.startsWith("secret:") ? ref.slice("secret:".length) : "github_pat";
      if (pat === null) {
        this.deps.secrets.delete(secretName);
      } else {
        this.deps.secrets.set(secretName, pat.trim());
        if (!next.tokenRef || !next.tokenRef.startsWith("secret:")) {
          next = GithubIntegrationConfig.parse({ ...next, tokenRef: `secret:${secretName}` });
        }
      }
    }
    this.deps.core.settings.set(GITHUB_INTEGRATION_SETTING_KEY, next);
    this.cachedLogin = undefined;
    this.lastError = undefined;
    if (this.running) this.schedule();
    return { config: next, status: await this.status(false) };
  }

  /** Resolve a GitHub API token according to `authMode` (`auto` | `pat` | `gh`). */
  async resolveAuth(opts: { pat?: string; authMode?: GithubAuthMode } = {}): Promise<GithubAuthResolution> {
    if (opts.pat?.trim()) {
      return { token: opts.pat.trim(), authSource: "pat" };
    }
    const config = this.getConfig();
    const mode = opts.authMode ?? config.authMode;
    const readPat = (): string | undefined => {
      try {
        return this.deps.secrets.resolveRef(config.tokenRef ?? DEFAULT_GITHUB_TOKEN_REF)?.trim() || undefined;
      } catch {
        return undefined;
      }
    };
    const readEnv = (): string | undefined =>
      this.env.GITHUB_TOKEN?.trim() || this.env.GH_TOKEN?.trim() || undefined;

    if (mode === "pat") {
      const token = readPat();
      return token ? { token, authSource: "pat" } : { authSource: "none" };
    }
    if (mode === "gh") {
      const token = await this.readGhToken();
      return token ? { token, authSource: "gh" } : { authSource: "none" };
    }
    // `auto`: PAT -> env -> `gh auth token`
    const patToken = readPat();
    if (patToken) return { token: patToken, authSource: "pat" };
    const envToken = readEnv();
    if (envToken) return { token: envToken, authSource: "env" };
    const ghToken = await this.readGhToken();
    if (ghToken) return { token: ghToken, authSource: "gh" };
    return { authSource: "none" };
  }

  private async githubJson<T>(path: string, token: string): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("GitHub API request timed out")), GITHUB_API_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(`${this.apiBase}${path}`, {
        method: "GET",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "Helm",
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = redactSecrets((await res.text().catch(() => "")).slice(0, 200));
        throw new Error(`GitHub API GET ${path} failed (${res.status})${detail ? `: ${detail}` : ""}`);
      }
      return (await res.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async testConnection(opts: { pat?: string; authMode?: GithubAuthMode } = {}): Promise<GithubTestConnectionResult> {
    const { token, authSource } = await this.resolveAuth(opts);
    if (!token) {
      return {
        ok: false,
        authSource: "none",
        error: "No GitHub token found (configure a PAT, set GITHUB_TOKEN/GH_TOKEN, or sign in with `gh auth login`).",
      };
    }
    try {
      const user = await this.githubJson<Raw>("/user", token);
      const login = str(user.login);
      if (!opts.pat) {
        this.cachedLogin = login;
        this.lastError = undefined;
      }
      return { ok: true, authSource, ...(login ? { login } : {}) };
    } catch (e) {
      const error = redactSecrets(errorMessage(e));
      if (!opts.pat) {
        this.lastError = error;
      }
      return { ok: false, authSource, error };
    }
  }

  async status(refresh = false): Promise<GithubIntegrationStatus> {
    const config = this.getConfig();
    const watchedPrCount = this.deps.core.threadLinks.findWatchedByKind("github_pr").length;
    const auth = await this.resolveAuth();
    let authSource: GithubAuthSource = auth.authSource;
    let login = auth.token ? this.cachedLogin : undefined;
    if (refresh && auth.token) {
      const tested = await this.testConnection();
      authSource = tested.authSource;
      login = tested.login;
    }
    return {
      configured: Boolean(auth.token),
      enabled: config.enabled,
      authSource,
      ...(login ? { login } : {}),
      ...(this.lastPollAt ? { lastPollAt: this.lastPollAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      watchedPrCount,
    };
  }

  /** The owner's own GitHub login, once known from auth/testing. */
  get selfLogin(): string | undefined {
    return this.cachedLogin;
  }

  /** `only`: the links it is for. `said`: the chats that have it from a trigger. */
  deliverWebhook(eventName: string, payload: Raw, delivery: string, only: (link: ThreadLink) => boolean, said: ReadonlySet<ThreadId>): DeliverGithubPrEventsResult {
    return this.deliver(extractGithubPrEventsFromWebhook(eventName, payload, delivery), this.getConfig(), only, said);
  }

  private deliver(events: readonly GithubPrInboundEvent[], config: GithubIntegrationConfig, only: (link: ThreadLink) => boolean, said?: ReadonlySet<ThreadId>): DeliverGithubPrEventsResult {
    const { core, chats, logger, reviewerLogin } = this.deps;
    return deliverGithubPrEvents({ core, chats, events, config, selfLogin: this.cachedLogin, reviewerLogin: reviewerLogin?.(), logger, only, said });
  }

  /** Trigger an immediate poll across all watched `github_pr` links (or a single `linkId`). */
  async pollNow(linkId?: string): Promise<{ checked: number; delivered: number; status?: GithubIntegrationStatus }> {
    if (this.polling && !linkId) return this.polling;
    const run = this.pollOnce(linkId).finally(() => {
      if (this.polling === run) this.polling = undefined;
    });
    if (!linkId) this.polling = run;
    return run;
  }

  private async pollOnce(linkId?: string): Promise<{ checked: number; delivered: number; status?: GithubIntegrationStatus }> {
    const config = this.getConfig();
    const links: ThreadLink[] = linkId
      ? (() => {
          const single = this.deps.core.threadLinks.get(linkId);
          return single && single.kind === "github_pr" ? [single] : [];
        })()
      : this.deps.core.threadLinks.findWatchedByKind("github_pr");

    const nowIso = this.deps.core.clock().toISOString();
    if (!links.length) {
      this.lastPollAt = nowIso;
      return { checked: 0, delivered: 0, status: await this.status(false) };
    }

    const { token } = await this.resolveAuth();
    if (!token) {
      this.lastError = "No GitHub token configured for polling";
      this.lastPollAt = nowIso;
      return { checked: 0, delivered: 0, status: await this.status(false) };
    }

    if (config.ignoreSelf && !this.cachedLogin) {
      try {
        const user = await this.githubJson<Raw>("/user", token);
        this.cachedLogin = str(user.login);
      } catch {
        // Best-effort self-login discovery.
      }
    }

    let checked = 0;
    let delivered = 0;
    let firstError: string | undefined;

    for (const link of links) {
      const ref = parseGithubPrRef(link.externalId) ?? (link.url ? parseGithubPrRef(link.url) : undefined);
      if (!ref) continue;

      const watchState = this.deps.core.threadLinks.getWatchState(link.id);
      const sinceQs = watchState.cursor ? `&since=${encodeURIComponent(watchState.cursor)}` : "";

      try {
        const pr = await this.githubJson<Raw>(`/repos/${ref.repo}/pulls/${ref.number}`, token);
        checked++;
        const events: GithubPrInboundEvent[] = [];

        if (config.watchIssueComments) {
          const comments = await this.githubJson<unknown[]>(
            `/repos/${ref.repo}/issues/${ref.number}/comments?per_page=100${sinceQs}`,
            token,
          );
          for (const raw of Array.isArray(comments) ? comments : []) {
            const c = asRecord(raw);
            if (!c || c.id === undefined || c.id === null) continue;
            events.push({
              kind: "issue_comment",
              key: `ic:${String(c.id)}`,
              repo: ref.repo,
              prNumber: ref.number,
              author: str(asRecord(c.user)?.login) ?? "unknown",
              body: typeof c.body === "string" ? c.body : "",
              url: str(c.html_url),
              createdAt: str(c.created_at),
            });
          }
        }

        if (config.watchReviewComments) {
          const comments = await this.githubJson<unknown[]>(
            `/repos/${ref.repo}/pulls/${ref.number}/comments?per_page=100${sinceQs}`,
            token,
          );
          for (const raw of Array.isArray(comments) ? comments : []) {
            const c = asRecord(raw);
            if (!c || c.id === undefined || c.id === null) continue;
            events.push({
              kind: "review_comment",
              key: `rc:${String(c.id)}`,
              repo: ref.repo,
              prNumber: ref.number,
              author: str(asRecord(c.user)?.login) ?? "unknown",
              body: typeof c.body === "string" ? c.body : "",
              path: str(c.path),
              line: posInt(c.line) ?? posInt(c.original_line),
              commitId: str(c.commit_id),
              url: str(c.html_url),
              createdAt: str(c.created_at),
            });
          }
        }

        if (config.watchReviews) {
          const reviews = await this.githubJson<unknown[]>(
            `/repos/${ref.repo}/pulls/${ref.number}/reviews?per_page=100`,
            token,
          );
          for (const raw of Array.isArray(reviews) ? reviews : []) {
            const r = asRecord(raw);
            if (!r || r.id === undefined || r.id === null) continue;
            const state = str(r.state) ?? "COMMENTED";
            if (state.toUpperCase() === "PENDING") continue;
            events.push({
              kind: "review",
              key: `rv:${String(r.id)}`,
              repo: ref.repo,
              prNumber: ref.number,
              author: str(asRecord(r.user)?.login) ?? "unknown",
              state,
              body: typeof r.body === "string" ? r.body : "",
              commitId: str(r.commit_id),
              url: str(r.html_url),
              submittedAt: str(r.submitted_at),
            });
          }
        }

        // Order comments/reviews chronologically before evaluating merge/state.
        events.sort((a, b) => {
          const ta =
            a.kind === "review" ? (a.submittedAt ?? "") : a.kind === "issue_comment" || a.kind === "review_comment" ? (a.createdAt ?? "") : "";
          const tb =
            b.kind === "review" ? (b.submittedAt ?? "") : b.kind === "issue_comment" || b.kind === "review_comment" ? (b.createdAt ?? "") : "";
          return ta.localeCompare(tb);
        });

        const headSha = str(asRecord(pr.head)?.sha);
        const title = str(pr.title);
        const url = str(pr.html_url) ?? ref.url;
        const mergedAt = str(pr.merged_at);

        if (pr.merged === true || Boolean(mergedAt)) {
          events.push({
            kind: "pr_merged",
            key: `pr_merged:${ref.number}`,
            repo: ref.repo,
            prNumber: ref.number,
            title,
            url,
            mergedBy: str(asRecord(pr.merged_by)?.login),
            mergeCommitSha: str(pr.merge_commit_sha),
            headSha,
            baseRef: str(asRecord(pr.base)?.ref),
            mergedAt,
          });
        } else {
          const state = str(pr.state)?.toLowerCase();
          events.push({
            kind: "pr_state",
            repo: ref.repo,
            prNumber: ref.number,
            status: state === "closed" ? "closed" : pr.draft === true ? "draft" : "open",
            title,
            url,
            headSha,
          });
        }

        const res = this.deliver(events, config, (l) => l.id === link.id);
        delivered += res.delivered;
        this.deps.core.threadLinks.markSeen(link.id, [], {
          cursor: nowIso,
          lastCheckedAt: nowIso,
          lastError: null,
        });
      } catch (e) {
        const errMsg = redactSecrets(errorMessage(e));
        firstError ??= errMsg;
        this.deps.core.threadLinks.markSeen(link.id, [], {
          lastCheckedAt: nowIso,
          lastError: errMsg,
        });
        this.deps.logger?.warn("GitHub PR poll failed for link", {
          area: "github",
          linkId: link.id,
          externalId: link.externalId,
          error: errMsg,
        });
      }
    }

    this.lastPollAt = nowIso;
    this.lastError = firstError;
    return { checked, delivered, status: await this.status(false) };
  }

  reload(): void {
    this.cachedLogin = undefined;
    if (this.running) this.schedule();
  }

  start(): void {
    this.running = true;
    this.schedule();
  }

  stop(): void {
    this.running = false;
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private schedule(): void {
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    const config = this.getConfig();
    if (!config.enabled) return;
    this.pollTimer = setInterval(() => {
      if (!this.deps.leads()) return;
      void this.pollNow().catch(() => undefined);
    }, config.pollIntervalSec * 1000);
    (this.pollTimer as { unref?: () => void }).unref?.();
  }
}
