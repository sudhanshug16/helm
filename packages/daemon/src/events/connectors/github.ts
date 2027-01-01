import type { HelmCore } from "@helm/core";
import { TASK_KEY_REGEX, type CiStatus, type ConnectorConfig, type Task, type TaskPRInfo, type TaskStatus } from "@helm/protocol";
import { getGithubIntegrationConfig, shipTaskOnMerge, type GithubPrWatcher } from "../../integrations/github-pr-watcher";
import { linkedBy, type TriggerEvents } from "../../triggers/events";
import { errorMessage, type Logger } from "../../util/log";
import { configString, publishConnectorStatus, seedConnector } from "./config";

type Raw = Record<string, unknown>;

const OPEN_STATUSES = ["backlog", "working", "needs_decision", "blocked", "in_review", "parked", "ready"] as const satisfies readonly TaskStatus[];

/** What one of the owner's GitHub webhooks took in. */
export interface GithubWebhookEvent {
  /** GitHub's own word for it, as in `pull_request`. */
  name: string;
  /** The Hub's, as in `github.pull_request.merged`. */
  topic: string;
  delivery: string;
  receivedAt: string;
  payload: Raw;
}

export interface CodexReviewState {
  headSha: string;
  clean: boolean;
}

/**
 * Parse an automated-review state marker from a PR comment / review body:
 * `<!-- codex-review-state:v1 {"head_sha":"abc1234","clean":true} -->` or
 * `codex-review-state:v1 head=abc1234 status=clean|blocking`.
 */
export function parseCodexReviewState(body: string): CodexReviewState | undefined {
  const idx = body.indexOf("codex-review-state:v1");
  if (idx < 0) return undefined;
  const rest = body.slice(idx + "codex-review-state:v1".length);
  const json = /^\s*(\{[^}]*\})/.exec(rest);
  if (json) {
    try {
      const o = JSON.parse(json[1] as string) as Raw;
      const head = String(o.head_sha ?? o.headSha ?? o.head ?? o.sha ?? "");
      if (!/^[0-9a-f]{7,40}$/i.test(head)) return undefined;
      const clean =
        typeof o.clean === "boolean"
          ? o.clean
          : typeof o.blocking === "number"
            ? o.blocking === 0
            : String(o.status ?? o.state ?? "").toLowerCase() === "clean";
      return { headSha: head, clean };
    } catch {
      return undefined;
    }
  }
  const head = /(?:head(?:_sha)?|sha)\s*[=:]\s*([0-9a-f]{7,40})/i.exec(rest)?.[1];
  if (!head) return undefined;
  const status = /(?:status|state)\s*[=:]\s*([a-z_]+)/i.exec(rest)?.[1]?.toLowerCase();
  const cleanFlag = /clean\s*[=:]\s*(true|false)/i.exec(rest)?.[1];
  const clean = cleanFlag ? cleanFlag.toLowerCase() === "true" : status === "clean" || status === "pass" || status === "passed";
  return { headSha: head, clean };
}

const CI_FROM_CONCLUSION = (status: string | undefined, conclusion: string | undefined): CiStatus => {
  if (status && status !== "completed") return status === "queued" || status === "pending" || status === "requested" || status === "waiting" ? "pending" : "running";
  switch (conclusion) {
    case "success":
    case "neutral":
    case "skipped":
      return "passed";
    case "cancelled":
      return "cancelled";
    case "failure":
    case "timed_out":
    case "action_required":
    case "startup_failure":
    case "stale":
      return "failed";
    default:
      return "pending";
  }
};

/** A failure recorded without its check (set by an agent, or before checks were tracked). Only a new head SHA clears it. */
const UNKNOWN_CHECK = "unknown";

/** Identity of a check across re-runs and new workflow runs on the same commit, so its next pass clears its failure. */
function checkKey(kind: "check_suite" | "check_run" | "workflow_run", run: Raw): string {
  if (kind === "workflow_run") return `${kind}:${String(run.workflow_id ?? run.name ?? "")}`;
  const app = (run.app ?? {}) as Raw;
  return `${kind}:${String(app.id ?? app.slug ?? "")}${kind === "check_run" ? `:${String(run.name ?? "")}` : ""}`;
}

/**
 * What happens on GitHub, from the webhooks of the owner's Hub: keeps tasks and links up to date without a model (linking
 * PRs to tasks by their `T-N` key, head, CI and automated review on `task.pr`, shipping a task when its PR merges), tells
 * the chats that are linked to the PR, and starts triggers.
 */
export class GithubConnector {
  constructor(
    private readonly opts: {
      core: HelmCore;
      events: TriggerEvents;
      prs: Pick<GithubPrWatcher, "deliverWebhook"> & { selfLogin?: string };
      logger: Logger;
      reviewerLogin?: string;
    },
  ) {
    seedConnector(opts.core, "github");
  }

  get connector(): ConnectorConfig | undefined {
    return this.opts.core.events.getConnectorByKind("github", "GitHub");
  }

  get reviewerLogin(): string | undefined {
    const connector = this.connector;
    return (connector && configString(connector, "reviewerLogin")) ?? this.opts.reviewerLogin;
  }

  /** Events of GitHub have come in, here or on another computer. */
  get configured(): boolean {
    return this.connector?.status === "connected";
  }

  /** Once it returns, what follows from the event is stored. The same one again changes nothing. */
  handleEvent({ name, topic, delivery, receivedAt, payload }: GithubWebhookEvent): void {
    const { core, events, prs } = this.opts;
    const connector = this.connector;
    if (connector?.enabled) publishConnectorStatus(core, connector, "connected");
    const repo = String(((payload.repository ?? {}) as Raw).full_name ?? "");
    const sender = String(((payload.sender ?? {}) as Raw).login ?? "");
    const pr = (payload.pull_request ?? {}) as Raw;
    const tasks = () => this.applyToTasks(name, payload, repo, this.reviewerLogin?.trim().toLowerCase());
    const key = `github:${delivery}`;
    const chats = () => prs.deliverWebhook(name, payload, delivery, linkedBy(receivedAt), events.chatsOfTriggers(key));
    // A merge ships the task, and that puts its chats away. They are told first.
    const merged = name === "pull_request" && payload.action === "closed" && pr.merged === true;
    if (!merged) tasks();
    const { wokenThreadIds } = chats();
    if (merged) tasks();
    const about = (payload.comment ?? payload.review ?? payload.pull_request ?? payload.issue ?? {}) as Raw;
    const selfLogin = (prs.selfLogin ?? (connector && configString(connector, "selfLogin")))?.trim().toLowerCase();
    const selfCaused = Boolean(selfLogin && sender.trim().toLowerCase() === selfLogin);
    events.offer({
      key, topic, about: repo, at: receivedAt,
      author: { type: "team_member", id: sender || "github", name: sender || "GitHub" },
      text: `[github ${repo}] ${this.summarize(name, payload)}${typeof about.html_url === "string" ? `\n\n${about.html_url}` : ""}`,
      ...(selfCaused && { selfCaused: true }),
    }, new Set(wokenThreadIds));
  }

  private summarize(kind: string, p: Raw): string {
    const pr = (p.pull_request ?? {}) as Raw;
    const issue = (p.issue ?? {}) as Raw;
    const action = p.action ? ` ${String(p.action)}` : "";
    switch (kind) {
      case "pull_request":
        return `PR #${String(pr.number)}${action}: ${String(pr.title ?? "")}`;
      case "pull_request_review":
        return `PR #${String(pr.number)} review ${String(((p.review ?? {}) as Raw).state ?? "")}`;
      case "pull_request_review_comment":
      case "issue_comment":
        return `#${String(pr.number ?? issue.number)} comment by ${String(((p.comment ?? {}) as Raw).user ? (((p.comment as Raw).user as Raw).login ?? "") : "")}: ${String(((p.comment ?? {}) as Raw).body ?? "").slice(0, 200)}`;
      case "check_suite":
      case "check_run":
      case "workflow_run": {
        const run = (p[kind] ?? {}) as Raw;
        return `${kind}${action} ${String(run.name ?? "")} ${String(run.conclusion ?? run.status ?? "")} @ ${String(run.head_sha ?? "").slice(0, 7)}`.trim();
      }
      case "issues":
        return `Issue #${String(issue.number)}${action}: ${String(issue.title ?? "")}`;
      case "push":
        return `push to ${String(p.ref ?? "")} (${((p.commits as unknown[]) ?? []).length} commits)`;
      default:
        return `${kind}${action}`;
    }
  }

  private tasksForPr(repo: string, number: number): Task[] {
    const all = this.opts.core.listTasks({
      status: [...OPEN_STATUSES, "shipped"],
      limit: 500,
    }).items;
    return all.filter((t) => t.pr?.repo === repo && t.pr.number === number);
  }

  private tasksForSha(repo: string, sha: string): Task[] {
    const all = this.opts.core.listTasks({ status: [...OPEN_STATUSES], limit: 500 }).items;
    return all.filter((t) => t.pr?.repo === repo && t.pr.headSha === sha);
  }

  private patchPr(task: Task, patch: Partial<TaskPRInfo>, crumb?: { kind: "pr_updated" | "review_completed"; label: string }): void {
    if (!task.pr) return;
    const next = { ...task.pr, ...patch };
    if (JSON.stringify(next) === JSON.stringify(task.pr)) return;
    this.opts.core.updateTask(task.id, { pr: next }, "github");
    if (crumb) this.opts.core.addBreadcrumb({ taskId: task.id, kind: crumb.kind, label: crumb.label, actorId: "github" });
  }

  /** Checks that failed on `sha` and have not passed since, from the task's own timeline. */
  private failedChecks(task: Task, sha: string): string[] {
    if (task.pr?.ciStatus !== "failed") return [];
    const last = this.opts.core.tasks.breadcrumbs(task.id)
      .findLast((b) => b.kind === "ci_status_changed" && b.payload.headSha === sha && Array.isArray(b.payload.failedChecks));
    const checks = (last?.payload.failedChecks ?? []) as string[];
    return checks.length ? checks : [UNKNOWN_CHECK];
  }

  /** Apply one check's result. A failed check keeps the PR failed until that same check passes or the head moves. */
  private applyCheck(task: Task, sha: string, check: string, result: CiStatus): void {
    const before = this.failedChecks(task, sha);
    const failed = new Set(before);
    if (result === "failed") failed.add(check);
    else if (result === "passed") failed.delete(check);
    const ciStatus = failed.size ? "failed" : result;
    if (ciStatus === task.pr?.ciStatus && failed.size === before.length) return;
    this.patchPr(task, { ciStatus });
    this.opts.core.addBreadcrumb({
      taskId: task.id, kind: "ci_status_changed", label: `CI ${ciStatus} @ ${sha.slice(0, 7)}`, actorId: "github",
      payload: { headSha: sha, failedChecks: [...failed] },
    });
  }

  private applyToTasks(kind: string, p: Raw, repo: string, reviewer?: string): string[] {
    const touched = new Set<string>();
    const core = this.opts.core;
    try {
      if (kind === "pull_request") {
        const pr = (p.pull_request ?? {}) as Raw;
        const number = Number(pr.number);
        const headSha = String(((pr.head ?? {}) as Raw).sha ?? "");
        let tasks = this.tasksForPr(repo, number);
        if (!tasks.length && (p.action === "opened" || p.action === "reopened" || p.action === "edited" || p.action === "ready_for_review")) {
          // Link by task key mentioned in title / body / branch.
          const text = `${String(pr.title ?? "")} ${String(pr.body ?? "")} ${String(((pr.head ?? {}) as Raw).ref ?? "")}`;
          for (const key of new Set((text.match(/\bT-[1-9]\d*\b/g) ?? []).filter((k) => TASK_KEY_REGEX.test(k)))) {
            try {
              const { task } = core.getTask({ key: key as `T-${string}` });
              if (task.pr || !headSha || headSha.length < 7) continue;
              core.updateTask(task.id, { pr: { repo, number, url: String(pr.html_url ?? `https://github.com/${repo}/pull/${number}`), headSha, ciStatus: "pending", codexClean: false, hasUxChanges: false, screenshotsAttached: false, deployStatus: "none" } }, "github");
              core.addBreadcrumb({ taskId: task.id, kind: "pr_opened", label: `PR #${number} linked (${repo})`, actorId: "github" });
              touched.add(task.id);
            } catch {
              // unknown key
            }
          }
          tasks = this.tasksForPr(repo, number);
        }
        for (const task of tasks) {
          if (headSha && task.pr && task.pr.headSha !== headSha) {
            this.patchPr(task, { headSha, ciStatus: "pending", codexClean: false }, { kind: "pr_updated", label: `PR #${number} head → ${headSha.slice(0, 7)}` });
            touched.add(task.id);
          }
          if (p.action === "closed" && pr.merged === true && getGithubIntegrationConfig(core).autoShipOnMerge) {
            shipTaskOnMerge(core, task.id, number, typeof pr.merged_at === "string" ? pr.merged_at : undefined);
            touched.add(task.id);
          }
        }
      } else if (kind === "check_suite" || kind === "workflow_run" || kind === "check_run") {
        const run = (p[kind] ?? {}) as Raw;
        const sha = String(run.head_sha ?? "");
        const ci = CI_FROM_CONCLUSION(run.status as string | undefined, run.conclusion as string | undefined);
        const prs = ((run.pull_requests as Raw[]) ?? []).map((x) => Number(x.number));
        const tasks = [...this.tasksForSha(repo, sha), ...prs.flatMap((n) => this.tasksForPr(repo, n).filter((t) => t.pr?.headSha === sha))];
        for (const task of new Map(tasks.map((t) => [t.id, t])).values()) {
          this.applyCheck(task, sha, checkKey(kind, run), ci);
          touched.add(task.id);
        }
      } else if (kind === "issue_comment" || kind === "pull_request_review" || kind === "pull_request_review_comment") {
        const subject = (p.pull_request ?? p.issue ?? {}) as Raw;
        const review = (p.review ?? p.comment ?? {}) as Raw;
        const author = ((review.user ?? {}) as Raw).login;
        const sender = ((p.sender ?? {}) as Raw).login;
        if (!reviewer || String(author ?? "").toLowerCase() !== reviewer || String(sender ?? "").toLowerCase() !== reviewer ||
            (kind === "issue_comment" && !subject.pull_request) ||
            !["created", "submitted", "edited"].includes(String(p.action))) return [...touched];
        const state = parseCodexReviewState(String(review.body ?? ""));
        const number = Number(subject.number);
        if (state && number) {
          for (const task of this.tasksForPr(repo, number)) {
            if (!task.pr?.headSha?.startsWith(state.headSha)) continue;
            this.patchPr(
              task,
              { codexReviewSha: task.pr.headSha, codexClean: state.clean },
              { kind: "review_completed", label: `Automated review ${state.clean ? "clean" : "has blocking findings"} @ ${state.headSha.slice(0, 7)}` },
            );
            touched.add(task.id);
          }
        }
      }
    } catch (e) {
      this.opts.logger.warn("github task update failed", { error: errorMessage(e) });
    }
    return [...touched];
  }
}
