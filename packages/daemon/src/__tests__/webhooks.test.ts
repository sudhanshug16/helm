import { helmAgentTemplate } from "@helm/protocol";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { hmacSha256Hex } from "../util/crypto";
import { parseCodexReviewState } from "../events/connectors/github";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

const GH_SECRET = "gh-webhook-secret";
const SLACK_SECRET = "slack-signing-secret";
let t: TestDaemon;

beforeAll(async () => {
  t = await startDaemon({
    // These tests pin the no-rule behaviour (events stay Pending, zero LLM calls): no seeded catch-all.
    seedMainAgent: false,
    script: [{ text: "Triage: acknowledged." }],
    config: {
      github: { webhookSecret: GH_SECRET, reviewerLogin: "codex-bot" },
      slack: { signingSecret: SLACK_SECRET, botUserId: "UHELMBOT", ownerUserId: "UOWNER" },
    },
  });
});
afterAll(async () => {
  await t.stop();
  cleanupDirs();
});

const github = (event: string, delivery: string, payload: unknown, secret = GH_SECRET) => {
  const body = JSON.stringify(payload);
  return fetch(`${t.url}/api/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": `sha256=${hmacSha256Hex(secret, body)}`,
    },
    body,
  });
};

const slack = (payload: unknown, opts: { secret?: string; ts?: number } = {}) => {
  const body = JSON.stringify(payload);
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  return fetch(`${t.url}/api/webhooks/slack`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-slack-request-timestamp": ts,
      "x-slack-signature": `v0=${hmacSha256Hex(opts.secret ?? SLACK_SECRET, `v0:${ts}:${body}`)}`,
    },
    body,
  });
};

const slackEvent = (id: string, user: string, text: string, extra: Record<string, unknown> = {}) => ({
  type: "event_callback",
  team_id: "T1",
  event_id: id,
  authorizations: [{ user_id: "UHELMBOT", is_bot: true }],
  event: { type: "message", user, text, channel: "C-SUPPORT", ts: `${Date.now() / 1000}`, ...extra },
});

describe("GitHub webhook", () => {
  test("rejects bad signatures, dedupes deliveries, links PRs to tasks and tracks CI + automated review without LLM calls", async () => {
    const before = t.llm.callCount;
    const { task } = await t.rpc("tasks.create", { title: "Fix login redirect", status: "working" });
    const pr = {
      action: "opened",
      repository: { full_name: "acme/web" },
      sender: { login: "dev1" },
      pull_request: { number: 42, title: `${task.key}: fix redirect`, body: "", html_url: "https://github.com/acme/web/pull/42", head: { sha: "abc1234def5678", ref: "fix-login" } },
    };
    expect((await github("pull_request", "d-0", pr, "wrong-secret")).status).toBe(401);
    const r1 = await github("pull_request", "d-1", pr);
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as any;
    expect(b1.duplicate).toBe(false);
    expect(b1.updatedTasks).toContain(task.id);
    const dup = (await (await github("pull_request", "d-1", pr)).json()) as any;
    expect(dup.duplicate).toBe(true);

    let got = (await t.rpc("tasks.get", { id: task.id })).task;
    expect(got.pr).toMatchObject({ repo: "acme/web", number: 42, headSha: "abc1234def5678", ciStatus: "pending" });

    await github("check_suite", "d-2", {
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
    await github("issue_comment", "d-peer-review", {
      ...review, sender: { login: "human-reviewer" }, comment: { ...review.comment, user: { login: "human-reviewer" } },
    });
    expect((await t.rpc("tasks.get", { id: task.id })).task.pr.codexClean).toBe(false);
    await github("issue_comment", "d-3", review);
    got = (await t.rpc("tasks.get", { id: task.id })).task;
    expect(got.pr.ciStatus).toBe("passed");
    expect(got.pr.codexClean).toBe(true);
    expect(got.pr.codexReviewSha).toBe("abc1234def5678");

    // A new push makes the review stale.
    await github("pull_request", "d-4", { ...pr, action: "synchronize", pull_request: { ...pr.pull_request, head: { sha: "fff9999aaa0000", ref: "fix-login" } } });
    got = (await t.rpc("tasks.get", { id: task.id })).task;
    expect(got.pr.headSha).toBe("fff9999aaa0000");
    expect(got.pr.codexClean).toBe(false);

    // Merge ships the task.
    await github("pull_request", "d-5", { ...pr, action: "closed", pull_request: { ...pr.pull_request, merged: true, head: { sha: "fff9999aaa0000", ref: "fix-login" } } });
    got = (await t.rpc("tasks.get", { id: task.id })).task;
    expect(got.status).toBe("shipped");

    const events = await t.rpc("events.list", { source: "github" });
    expect(events.items.length).toBe(6);
    expect(events.items.every((e: { status: string }) => e.status === "pending")).toBe(true);
    expect(t.llm.callCount).toBe(before);
  });

  const linkedTask = async (number: number, sha: string) => {
    const { task } = await t.rpc("tasks.create", { title: `Linked to ${number}`, status: "working" });
    const pr = {
      repository: { full_name: "acme/web" },
      sender: { login: "dev1" },
      pull_request: { number, title: `${task.key}: change`, body: "", html_url: `https://github.com/acme/web/pull/${number}`, head: { sha, ref: `pr-${number}` } },
    };
    await github("pull_request", `open-${number}`, { ...pr, action: "opened" });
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
      await checkRun(`ci-${number}`, sha, "build", "success");
      expect(await get()).toMatchObject({ status, pr: { ciStatus: "passed" } });
      await github("pull_request", `merge-${number}`, { ...pr, action: "closed", pull_request: { ...pr.pull_request, merged: true } });
      expect((await get()).status).toBe("shipped");
    }
  });

  test("a failed check keeps CI failed until that same check passes or the head SHA changes", async () => {
    const sha = "6000000aaaabbbb";
    const { pr, get } = await linkedTask(60, sha);
    const ci = async () => (await get()).pr.ciStatus;
    await checkRun("f-1", sha, "test", "failure");
    await checkRun("f-2", sha, "lint", "failure");
    await checkRun("f-3", sha, "build", "success");
    expect(await ci()).toBe("failed");
    await checkRun("f-4", sha, "test", "success");
    expect(await ci()).toBe("failed");
    await checkRun("f-5", sha, "lint", "success");
    expect(await ci()).toBe("passed");

    await checkRun("f-6", sha, "test", "failure");
    const next = "6111111aaaabbbb";
    await github("pull_request", "sync-60", { ...pr, action: "synchronize", pull_request: { ...pr.pull_request, head: { sha: next, ref: "pr-60" } } });
    await checkRun("f-7", next, "build", "success");
    expect(await ci()).toBe("passed");
  });

  test("parses codex-review-state markers in both formats", () => {
    expect(parseCodexReviewState("codex-review-state:v1 head=abc1234 status=blocking")).toEqual({ headSha: "abc1234", clean: false });
    expect(parseCodexReviewState('x <!-- codex-review-state:v1 {"headSha":"deadbeef","blocking":0} -->')).toEqual({ headSha: "deadbeef", clean: true });
    expect(parseCodexReviewState("no marker")).toBeUndefined();
  });
});

describe("Slack Events API", () => {
  test("url_verification challenge and signature checks", async () => {
    const r = await slack({ type: "url_verification", challenge: "abc" });
    expect(await r.json()).toEqual({ challenge: "abc" });
    expect((await slack({ type: "url_verification", challenge: "x" }, { secret: "nope" })).status).toBe(401);
    expect((await slack({ type: "url_verification", challenge: "x" }, { ts: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(401);
  });

  test("without a routing rule, events stay in the inbox (zero LLM); self-bot messages are suppressed", async () => {
    const before = t.llm.callCount;
    const r = (await (await slack(slackEvent("Ev1", "UTEAM", "is the API down?"))).json()) as any;
    expect(r.eventId).toBeTruthy();
    const bot = (await (await slack(slackEvent("Ev2", "UHELMBOT", "I am Helm"))).json()) as any;
    expect(bot.ignored).toBe(true);
    const botId = (await (await slack(slackEvent("Ev3", "UX", "integration", { bot_id: "B1" }))).json()) as any;
    expect(botId.ignored).toBe(true);
    const evs = await t.rpc("events.list", { source: "slack" });
    expect(evs.items.length).toBe(1);
    expect(evs.items[0].status).toBe("pending");
    expect(t.llm.callCount).toBe(before);
  });

  test("a wake_role rule wakes the routed agent with the event in its main thread", async () => {
    const { role: support } = t.daemon.core.upsertRole({ role: HELM_ROLE });
    await t.rpc("routing.rules.upsert", { rule: { name: "support channel", source: "slack", matchPattern: "C-SUPPORT:**", targetRoleId: support.id, action: "wake_role" } });
    const before = t.llm.callCount;
    const r = (await (await slack(slackEvent("Ev4", "UTEAM", "<@UHELMBOT> customer cannot log in"))).json()) as any;
    expect(r.runId).toMatch(/^run_/);
    const run = await t.daemon.runtime.waitForRun(r.runId);
    expect(run.status).toBe("completed");
    expect(run.triggerEventId).toBe(r.eventId);
    expect(t.llm.callCount).toBe(before + 1);
    const last = t.llm.requests.at(-1)!;
    const text = JSON.stringify(last.messages);
    expect(text).toContain("@helm customer cannot log in");
    expect(text).toContain("(team_member)");
    // Same Slack post (message + app_mention) is deduped by channel:ts.
    const dupPayload = slackEvent("Ev5", "UTEAM", "dup");
    const first = (await (await slack(dupPayload)).json()) as any;
    const second = (await (await slack({ ...dupPayload, event_id: "Ev6", event: { ...dupPayload.event, type: "app_mention" } })).json()) as any;
    expect(second.duplicate).toBe(true);
    await t.daemon.runtime.waitForRun(first.runId);
  });
});

describe("generic webhook connector", () => {
  test("HMAC-verified, idempotent, and a create_task rule files a task with zero LLM calls", async () => {
    const { connector } = await t.rpc("connectors.upsert", { connector: { kind: "webhook", name: "uptime", config: { auth: "hmac", secret: "secret:uptime-hook" } } });
    const { role: orch } = t.daemon.core.upsertRole({ role: HELM_ROLE });
    await t.rpc("routing.rules.upsert", { rule: { name: "outages", source: "webhook", matchPattern: "uptime:*DOWN*", targetRoleId: orch.id, action: "create_task" } });
    t.daemon.secrets.set("uptime-hook", "hook-secret");

    const send = (body: unknown, key: string, secret = "hook-secret") => {
      const raw = JSON.stringify(body);
      return fetch(`${t.url}/api/webhooks/${connector.id}`, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key, "x-helm-signature": `sha256=${hmacSha256Hex(secret, raw)}` },
        body: raw,
      });
    };
    const before = t.llm.callCount;
    expect((await send({ summary: "api DOWN" }, "k1", "bad")).status).toBe(401);
    const r = (await (await send({ summary: "api DOWN in us-east" }, "k1")).json()) as any;
    expect(r.taskId).toMatch(/^task_/);
    const again = (await (await send({ summary: "api DOWN in us-east" }, "k1")).json()) as any;
    expect(again.duplicate).toBe(true);
    const noise = (await (await send({ summary: "api UP" }, "k2")).json()) as any;
    expect(noise.taskId).toBeUndefined();
    expect(noise.status).toBe("pending");
    expect((await fetch(`${t.url}/api/webhooks/uptime`, { method: "POST", body: "{}" })).status).toBe(401);
    const { task } = await t.rpc("tasks.get", { id: r.taskId });
    expect(task.title).toBe("api DOWN in us-east");
    expect(t.llm.callCount).toBe(before);
  });
});
