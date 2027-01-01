import { helmAgentTemplate, SLACK_TRIGGER_ID } from "@helm/protocol";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parseCodexReviewState } from "../events/connectors/github";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

let t: TestDaemon;

beforeAll(async () => {
  t = await startDaemon({
    script: [{ text: "Triage: acknowledged." }],
    config: {
      github: { reviewerLogin: "codex-bot" },
      slack: { botUserId: "UHELMBOT", ownerUserId: "UOWNER" },
    },
  });
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

/** As the Hub hands it on. */
const github = (name: string, delivery: string, payload: Record<string, unknown>) =>
  t.daemon.github.handleEvent({ name, topic: `github.${name}.${payload.action}`, delivery, receivedAt: new Date().toISOString(), payload });

let posts = 0;
const slackEvent = (user: string, text: string, extra: Record<string, unknown> = {}) => ({
  type: "event_callback",
  team_id: "T1",
  authorizations: [{ user_id: "UHELMBOT", is_bot: true }],
  event: { type: "message", user, text, channel: "C-SUPPORT", ts: `${Date.now() / 1000}${++posts}`, ...extra },
});

describe("GitHub events", () => {
  test("links PRs to tasks and tracks CI + automated review without LLM calls, and the same delivery again changes nothing", async () => {
    const before = t.llm.callCount;
    const { task } = await t.rpc("tasks.create", { title: "Fix login redirect", status: "working" });
    const pr = {
      action: "opened",
      repository: { full_name: "acme/web" },
      sender: { login: "dev1" },
      pull_request: { number: 42, title: `${task.key}: fix redirect`, body: "", html_url: "https://github.com/acme/web/pull/42", head: { sha: "abc1234def5678", ref: "fix-login" } },
    };
    github("pull_request", "d-1", pr);
    const ops = t.daemon.core.oplog.count();
    github("pull_request", "d-1", pr);
    expect(t.daemon.core.oplog.count()).toBe(ops);

    let got = (await t.rpc("tasks.get", { id: task.id })).task;
    expect(got.pr).toMatchObject({ repo: "acme/web", number: 42, headSha: "abc1234def5678", ciStatus: "pending" });

    github("check_suite", "d-2", {
      action: "completed",
      repository: { full_name: "acme/web" },
      sender: { login: "github-actions" },
      check_suite: { head_sha: "abc1234def5678", status: "completed", conclusion: "success", pull_requests: [{ number: 42 }] },
    });
    const review = {
      action: "created",
      repository: { full_name: "acme/web" },
      sender: { login: "codex-bot" },
      issue: { number: 42, pull_request: {} },
      comment: { body: 'Review done.\n<!-- codex-review-state:v1 {"head_sha":"abc1234","clean":true} -->', user: { login: "codex-bot" } },
    };
    github("issue_comment", "d-peer-review", {
      ...review, sender: { login: "human-reviewer" }, comment: { ...review.comment, user: { login: "human-reviewer" } },
    });
    expect((await t.rpc("tasks.get", { id: task.id })).task.pr.codexClean).toBe(false);
    github("issue_comment", "d-3", review);
    got = (await t.rpc("tasks.get", { id: task.id })).task;
    expect(got.pr.ciStatus).toBe("passed");
    expect(got.pr.codexClean).toBe(true);
    expect(got.pr.codexReviewSha).toBe("abc1234def5678");

    // A new push makes the review stale.
    github("pull_request", "d-4", { ...pr, action: "synchronize", pull_request: { ...pr.pull_request, head: { sha: "fff9999aaa0000", ref: "fix-login" } } });
    got = (await t.rpc("tasks.get", { id: task.id })).task;
    expect(got.pr.headSha).toBe("fff9999aaa0000");
    expect(got.pr.codexClean).toBe(false);

    // Merge ships the task.
    github("pull_request", "d-5", { ...pr, action: "closed", pull_request: { ...pr.pull_request, merged: true, head: { sha: "fff9999aaa0000", ref: "fix-login" } } });
    got = (await t.rpc("tasks.get", { id: task.id })).task;
    expect(got.status).toBe("shipped");

    expect(t.daemon.core.listRuns().items).toEqual([]);
    expect(t.llm.callCount).toBe(before);
  });

  const linkedTask = async (number: number, sha: string) => {
    const { task } = await t.rpc("tasks.create", { title: `Linked to ${number}`, status: "working" });
    const pr = {
      repository: { full_name: "acme/web" },
      sender: { login: "dev1" },
      pull_request: { number, title: `${task.key}: change`, body: "", html_url: `https://github.com/acme/web/pull/${number}`, head: { sha, ref: `pr-${number}` } },
    };
    github("pull_request", `open-${number}`, { ...pr, action: "opened" });
    return { task, pr, get: async () => (await t.rpc("tasks.get", { id: task.id })).task };
  };
  // Each delivery comes from a new check suite, as when GitHub starts another workflow run on the same commit.
  const checkRun = (delivery: string, sha: string, name: string, conclusion: string) => github("check_run", delivery, {
    action: "completed", repository: { full_name: "acme/web" }, sender: { login: "github-actions" },
    check_run: { name, head_sha: sha, status: "completed", conclusion, check_suite: { id: Number(delivery.slice(-1)) }, pull_requests: [] },
  });

  test("tracks CI on and ships tasks that are in review or blocked", async () => {
    for (const [i, status] of (["in_review", "blocked"] as const).entries()) {
      const number = 50 + i;
      const sha = `5${i}00000aaaabbbb`;
      const { task, pr, get } = await linkedTask(number, sha);
      t.daemon.core.moveTaskStatus(task.id, status);
      checkRun(`ci-${number}`, sha, "build", "success");
      expect(await get()).toMatchObject({ status, pr: { ciStatus: "passed" } });
      github("pull_request", `merge-${number}`, { ...pr, action: "closed", pull_request: { ...pr.pull_request, merged: true } });
      expect((await get()).status).toBe("shipped");
    }
  });

  test("a failed check keeps CI failed until that same check passes or the head SHA changes", async () => {
    const sha = "6000000aaaabbbb";
    const { pr, get } = await linkedTask(60, sha);
    const ci = async () => (await get()).pr.ciStatus;
    checkRun("f-1", sha, "test", "failure");
    checkRun("f-2", sha, "lint", "failure");
    checkRun("f-3", sha, "build", "success");
    expect(await ci()).toBe("failed");
    checkRun("f-4", sha, "test", "success");
    expect(await ci()).toBe("failed");
    checkRun("f-5", sha, "lint", "success");
    expect(await ci()).toBe("passed");

    checkRun("f-6", sha, "test", "failure");
    const next = "6111111aaaabbbb";
    github("pull_request", "sync-60", { ...pr, action: "synchronize", pull_request: { ...pr.pull_request, head: { sha: next, ref: "pr-60" } } });
    checkRun("f-7", next, "build", "success");
    expect(await ci()).toBe("passed");
  });

  test("parses codex-review-state markers in both formats", () => {
    expect(parseCodexReviewState("codex-review-state:v1 head=abc1234 status=blocking")).toEqual({ headSha: "abc1234", clean: false });
    expect(parseCodexReviewState('x <!-- codex-review-state:v1 {"headSha":"deadbeef","blocking":0} -->')).toEqual({ headSha: "deadbeef", clean: true });
    expect(parseCodexReviewState("no marker")).toBeUndefined();
  });

  test("PR comments and merges are told to the chats that watch the PR", async () => {
    const { core } = t.daemon;
    const { role } = core.upsertRole({ role: HELM_ROLE });
    const { task } = await t.rpc("tasks.create", { title: "Ship checkout fix", status: "working" });
    core.moveTaskStatus(task.id, "in_review");
    const chat = core.createThread({ roleId: role.id, kind: "side_chat", title: "PR 88", taskId: task.id });
    const { link } = core.attachThreadLink({
      threadId: chat.id,
      kind: "github_pr",
      externalId: "acme/web#88",
      url: "https://github.com/acme/web/pull/88",
      status: "open",
      watchEnabled: true,
    });

    // PR issue comment posts to the linked chat and wakes AgentRuntime.
    github("issue_comment", "pr88-c1", {
      action: "created",
      repository: { full_name: "acme/web" },
      sender: { login: "alice" },
      issue: { number: 88, pull_request: {} },
      comment: { id: 8801, body: "Please add a unit test.", html_url: "https://github.com/acme/web/pull/88#issuecomment-8801", user: { login: "alice" } },
    });
    const msgsAfterComment = core.listThreadMessages(chat.id).items.filter((m) => m.authorId === "github-pr-watcher");
    expect(msgsAfterComment).toHaveLength(1);
    expect(msgsAfterComment[0]!.content).toContain("Please add a unit test.");

    // Wait for woken run to settle before merge.
    for (const run of core.listActiveRuns().filter((r) => r.threadId === chat.id)) {
      await t.daemon.runtime.waitForRun(run.id);
    }

    // PR merged marks thread_link merged + watchEnabled=false, ships linked task, and notifies the chat.
    github("pull_request", "pr88-merge", {
      action: "closed",
      repository: { full_name: "acme/web" },
      sender: { login: "alice" },
      pull_request: {
        number: 88,
        title: "Fix checkout race",
        merged: true,
        merged_at: "2026-12-26T10:00:00Z",
        merged_by: { login: "alice" },
        merge_commit_sha: "deadbeef1234",
        html_url: "https://github.com/acme/web/pull/88",
        head: { sha: "abc1234567890", ref: "fix-checkout" },
        base: { ref: "main" },
      },
    });

    const updatedLink = core.getThreadLink(link.id)!;
    expect(updatedLink.status).toBe("merged");
    expect(updatedLink.watchEnabled).toBe(false);
    expect(updatedLink.meta.merged).toBe(true);
    expect((await t.rpc("tasks.get", { id: task.id })).task.status).toBe("shipped");

    const msgsAfterMerge = core.threads.transcript(chat.id).filter((m) => m.authorId === "github-pr-watcher");
    expect(msgsAfterMerge).toHaveLength(2);
    expect(msgsAfterMerge[1]!.content).toContain("was merged");

    for (const run of core.listActiveRuns().filter((r) => r.threadId === chat.id)) {
      await t.daemon.runtime.waitForRun(run.id);
    }
  });

  test("a linked chat with autoWake off does not suppress its own trigger, and owner's own GitHub comments cap at 6 an hour", async () => {
    const { core, githubPrWatcher } = t.daemon;
    core.settings.set("integration.github", { enabled: true, autoWake: false, wakeOnMerge: false });
    const chat = core.createThread({ roleId: core.getDefaultRoleId()!, kind: "side_chat", title: "PR 101" });
    core.attachThreadLink({ threadId: chat.id, kind: "github_pr", externalId: "acme/web#101", status: "open", watchEnabled: true });
    const chatTrigger = core.saveTrigger({ name: "Watch PR 101", say: "React", threadId: chat.id, when: { kind: "event", topic: "github.**", about: ["acme/web"] } });

    github("issue_comment", "pr101-c1", {
      action: "created",
      repository: { full_name: "acme/web" },
      sender: { login: "alice" },
      issue: { number: 101, pull_request: {} },
      comment: { id: 10101, body: "Needs rebase", user: { login: "alice" } },
    });
    expect(core.runs.list({ triggerId: chatTrigger.id }).items).toHaveLength(1);
    for (const run of core.listActiveRuns().filter((r) => r.threadId === chat.id)) await t.daemon.runtime.waitForRun(run.id);

    // Restore default autoWake so we don't affect later tests.
    core.settings.set("integration.github", { enabled: true, autoWake: true, wakeOnMerge: true });
    core.deleteTrigger(chatTrigger.id);

    // Owner's own GitHub login commenting in a loop is capped at 6 turns/hour per trigger; another user is not.
    (githubPrWatcher as unknown as { cachedLogin?: string }).cachedLogin = "owner-gh";
    const loopTrigger = core.saveTrigger({
      name: "Answer PR comments", say: "Reply", threadId: core.createThread({ title: "GH loop" }).id,
      when: { kind: "event", topic: "github.issue_comment.created", about: ["acme/web"] },
    });
    for (let i = 1; i <= 8; i++) {
      github("issue_comment", `self-${i}`, {
        action: "created",
        repository: { full_name: "acme/web" },
        sender: { login: "owner-gh" },
        issue: { number: 202, pull_request: {} },
        comment: { id: 20200 + i, body: `Self reply ${i}`, user: { login: "owner-gh" } },
      });
    }
    expect(core.runs.list({ triggerId: loopTrigger.id }).items).toHaveLength(6);
    github("issue_comment", "other-1", {
      action: "created",
      repository: { full_name: "acme/web" },
      sender: { login: "teammate" },
      issue: { number: 202, pull_request: {} },
      comment: { id: 20299, body: "Real question", user: { login: "teammate" } },
    });
    expect(core.runs.list({ triggerId: loopTrigger.id }).items).toHaveLength(7);
    (githubPrWatcher as unknown as { cachedLogin?: string }).cachedLogin = undefined;
    core.deleteTrigger(loopTrigger.id);
    for (const run of core.listActiveRuns()) await t.daemon.runtime.waitForRun(run.id);
  });

  test("half-synced PR comments get their missing turn on replay, and comments only marked seen do not suppress a chat's trigger", async () => {
    const { core, triggerEvents } = t.daemon;
    const chat = core.createThread({ roleId: core.getDefaultRoleId()!, kind: "side_chat", title: "PR 303" });
    const link = core.attachThreadLink({ threadId: chat.id, kind: "github_pr", externalId: "acme/web#303", status: "open", watchEnabled: true }).link;
    const chatTrigger = core.saveTrigger({ name: "Watch PR 303", say: "React", threadId: chat.id, when: { kind: "event", topic: "github.**", about: ["acme/web"] } });

    // 1. Half-synced: the linked chat received only the message (wake: false) without its run.
    triggerEvents.tell(link, {
      key: "github:ic:30301", topic: "github.issue_comment.created", about: "acme/web", at: new Date().toISOString(),
      author: { type: "system", id: "github-pr-watcher", name: "GitHub" }, text: "Half-synced comment",
    }, false);
    expect(core.listRuns({ threadId: chat.id }).items).toHaveLength(0);
    // Replaying the webhook writes the missing turn (not a duplicate message) and suppresses the chat's trigger.
    github("issue_comment", "pr303-c1", {
      action: "created", repository: { full_name: "acme/web" }, sender: { login: "alice" },
      issue: { number: 303, pull_request: {} },
      comment: { id: 30301, body: "Half-synced comment", user: { login: "alice" } },
    });
    expect(core.listRuns({ threadId: chat.id }).items).toHaveLength(1);
    expect(core.runs.list({ triggerId: chatTrigger.id }).items).toHaveLength(0);
    for (const run of core.listActiveRuns().filter((r) => r.threadId === chat.id)) await t.daemon.runtime.waitForRun(run.id);

    // 2. Comment only marked seen (e.g. from ignoreSelf polling): never delivered to the chat, so the trigger still starts.
    core.threadLinks.markSeen(link.id, ["ic:30302"]);
    github("issue_comment", "pr303-c2", {
      action: "created", repository: { full_name: "acme/web" }, sender: { login: "alice" },
      issue: { number: 303, pull_request: {} },
      comment: { id: 30302, body: "Seen-only comment", user: { login: "alice" } },
    });
    expect(core.runs.list({ triggerId: chatTrigger.id }).items).toHaveLength(1);
    core.deleteTrigger(chatTrigger.id);
    for (const run of core.listActiveRuns().filter((r) => r.threadId === chat.id)) await t.daemon.runtime.waitForRun(run.id);
  });
});

describe("Slack messages", () => {
  const turns = () => t.daemon.core.runs.list({ triggerId: SLACK_TRIGGER_ID }).items;

  test("what Helm or a bot wrote, edits, and what comes while Slack is switched off start nothing", async () => {
    t.daemon.core.seedSlackTrigger();
    const { slack } = t.daemon;
    slack.handleEnvelope(slackEvent("UHELMBOT", "I am Helm"));
    slack.handleEnvelope(slackEvent("UX", "integration", { bot_id: "B1" }));
    slack.handleEnvelope(slackEvent("UX", "edited", { subtype: "message_changed" }));
    slack.handleEnvelope({ ...slackEvent("UX", "other"), type: "app_rate_limited" });
    const connector = slack.connector!;
    await t.rpc("connectors.upsert", { connector: { ...connector, enabled: false } });
    slack.handleEnvelope(slackEvent("UX", "is anybody there?"));
    await t.rpc("connectors.upsert", { connector: { ...connector, enabled: true } });
    expect(turns()).toEqual([]);
  });

  test("a message wakes Helm in its main chat, once, though a mention comes twice", async () => {
    t.daemon.core.seedSlackTrigger();
    const before = t.llm.callCount;
    const post = slackEvent("UTEAM", "<@UHELMBOT> customer cannot log in");
    t.daemon.slack.handleEnvelope(post);
    const [run] = turns();
    expect((await t.daemon.runtime.waitForRun(run!.id)).status).toBe("completed");
    expect(run).toMatchObject({ topic: "slack.mention", threadId: t.daemon.core.ensureRoleMainThread().id });
    expect(t.llm.callCount).toBe(before + 1);
    const text = JSON.stringify(t.llm.requests.at(-1)!.messages);
    expect(text).toContain("@helm customer cannot log in");
    expect(text).toContain("(team_member)");
    t.daemon.slack.handleEnvelope({ ...post, event: { ...post.event, type: "app_mention" } });
    expect(turns()).toHaveLength(1);
  });
});
