import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LlmRequest, MockTurn } from "../llm/router";
import { hmacSha256Hex } from "../util/crypto";
import { cleanupDirs, openStream, startDaemon, type TestDaemon } from "./helpers";
import { DEFAULT_ROLE_PACKS } from "@helm/protocol/role-fixtures";

const SLACK_SECRET = "slack-secret";
let t: TestDaemon;
let slackApi: ReturnType<typeof Bun.serve>;
const posted: { channel: string; text: string; thread_ts?: string; auth: string | null }[] = [];

/** Deterministic "support agent": reply in Slack, then ship the task if asked. */
function supportScript(req: LlmRequest): MockTurn {
  const last = req.messages.at(-1)!;
  const results = last.content.filter((b) => b.type === "tool_result") as { toolName: string; isError?: boolean; content: string }[];
  if (!results.length) {
    const asked = JSON.stringify(last.content);
    return {
      text: "Let me let the customer know.",
      toolCalls: [{ name: "slack_post_message", input: { channel: "C-SUPPORT", text: asked.includes("ship") ? "We're on it and shipping the fix." : "Looking into it." } }],
    };
  }
  const r = results[0]!;
  if (r.content.includes("needs_chat_confirmation")) return { text: "Should I post that update in C-SUPPORT? Reply yes to send it." };
  if (r.toolName === "slack_post_message" && !r.isError && JSON.stringify(req.messages).includes("ship T-1")) {
    return { toolCalls: [{ name: "helm_task_move", input: { task: "T-1", status: "shipped", note: "customer notified", result: "Fix shipped; customer notified in #support." } }] };
  }
  return { text: r.isError ? `Could not complete: ${r.content}` : "Done — the customer has been updated." };
}

const slack = (user: string, text: string, ts: string) => {
  const body = JSON.stringify({
    type: "event_callback",
    event_id: `Ev-${ts}`,
    authorizations: [{ user_id: "UHELM", is_bot: true }],
    event: { type: "message", user, text, channel: "C-SUPPORT", ts },
  });
  const now = String(Math.floor(Date.now() / 1000));
  return fetch(`${t.url}/api/webhooks/slack`, {
    method: "POST",
    headers: { "x-slack-request-timestamp": now, "x-slack-signature": `v0=${hmacSha256Hex(SLACK_SECRET, `v0:${now}:${body}`)}`, "content-type": "application/json" },
    body,
  }).then((r) => r.json() as Promise<any>);
};

beforeAll(async () => {
  slackApi = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/chat.postMessage")) {
        posted.push({ ...((await req.json()) as { channel: string; text: string }), auth: req.headers.get("authorization") });
        return Response.json({ ok: true, ts: "1700000000.000100", channel: "C-SUPPORT" });
      }
      return Response.json({ ok: false, error: "unknown_method" });
    },
  });
  t = await startDaemon({
    coreOptions: { seedRoles: DEFAULT_ROLE_PACKS },
    script: supportScript,
    config: {
      slack: { signingSecret: SLACK_SECRET, botToken: "xoxb-test", apiBaseUrl: `http://127.0.0.1:${slackApi.port}/api`, ownerUserId: "UOWNER", botUserId: "UHELM" },
    },
  });
});
afterAll(async () => {
  await t.stop();
  slackApi.stop(true);
  cleanupDirs();
});

describe("collaborative request → plain-chat confirmation → habit → resume → ship → auto-archive", () => {
  test("full flow", async () => {
    const stream = await openStream(t.url);
    await stream.waitFor((f) => f.kind === "hello");
    stream.send({ kind: "subscribe", topics: [] });

    const { roles } = await t.rpc("agents.list");
    const support = roles.find((r: { slug: string }) => r.slug === "support");
    await t.rpc("routing.rules.upsert", { rule: { name: "support", source: "slack", matchPattern: "C-SUPPORT:**", targetRoleId: support.id, action: "wake_role" } });

    // A task in "ready" with a linked side chat that should auto-archive when it lands.
    const { task } = await t.rpc("tasks.create", { title: "Login bug for ACME", status: "working", ownerRoleId: support.id });
    await t.rpc("tasks.update", { id: task.id, patch: { status: "ready" } });
    const { thread: side } = await t.rpc("threads.create", { roleId: support.id, kind: "side_chat", taskId: task.id, title: "Investigate login bug" });
    expect(side.autoArchiveOnTaskLand).toBe(true);

    // 1. A teammate asks in Slack. Posting to Slack is high_external: no habit, no owner go-ahead → the agent asks in chat.
    const ev = await slack("UTEAM", "Please tell ACME we're on it and ship T-1", "1700000001.000001");
    expect(ev.runId).toMatch(/^run_/);
    const first = await t.daemon.runtime.waitForRun(ev.runId);
    expect(first.status).toBe("completed");
    expect(posted.length).toBe(0);
    expect((await t.rpc("decisions.list", {})).items.length).toBe(0);
    const asked = t.daemon.core.threads.transcript(first.threadId).at(-1)!;
    expect(asked.content).toBe("Should I post that update in C-SUPPORT? Reply yes to send it.");
    expect(asked.toolCalls[0]).toMatchObject({ tool: "slack_post_message", status: "blocked", output: { status: "needs_chat_confirmation", action: "slack.post_message", target: "C-SUPPORT" } });
    expect(t.authz.judgeCalls.length).toBe(1);
    const { verdicts } = await t.rpc("authz.verdicts.list", { threadId: first.threadId });
    expect(verdicts[0]).toMatchObject({ verdict: "needs_confirmation", source: "judge_block", toolName: "slack_post_message", impactTier: "high_external" });

    // 2. The owner says yes in the same conversation; the agent retries, the judge sees the go-ahead, it posts and ships.
    t.llm.setScript((req) => {
      const last = req.messages.at(-1)!;
      const results = last.content.filter((b) => b.type === "tool_result") as { toolName: string; isError?: boolean; content: string }[];
      if (!results.length) return { toolCalls: [{ name: "slack_post_message", input: { channel: "C-SUPPORT", text: "We're on it and shipping the fix." } }] };
      const r = results[0]!;
      if (r.toolName === "slack_post_message" && !r.isError && !r.content.includes("needs_chat_confirmation")) {
        return { toolCalls: [{ name: "helm_task_move", input: { task: "T-1", status: "shipped", note: "customer notified", result: "Fix shipped; customer notified in #support." } }] };
      }
      return { text: r.content.includes("needs_chat_confirmation") ? "Should I post it?" : "Done — the customer has been updated." };
    });
    const reply = await t.rpc("threads.send", { threadId: first.threadId, content: "Yes, go ahead and send it." });
    const done = await t.daemon.runtime.waitForRun(reply.runId);
    expect(done.status).toBe("completed");
    expect(posted.length).toBe(1);
    expect(posted[0]).toMatchObject({ channel: "C-SUPPORT", text: "We're on it and shipping the fix.", auth: "Bearer xoxb-test" });

    const shipped = (await t.rpc("tasks.get", { id: task.id })).task;
    expect(shipped.status).toBe("shipped");
    const sideAfter = (await t.rpc("threads.list", { taskId: task.id })).items.find((x: { id: string }) => x.id === side.id);
    expect(sideAfter.status).toBe("archived");
    await stream.waitEvent("thread.updated", (e) => e.thread.id === side.id && e.thread.status === "archived");
    expect(t.daemon.core.listTaskMessages(task.id).some((m) => m.content === "Fix shipped; customer notified in #support.")).toBe(true);
    const final = t.daemon.core.threads.transcript(done.threadId).at(-1)!;
    expect(final.content).toBe("Done — the customer has been updated.");
    expect(final.toolCalls.map((c) => [c.tool, c.status])).toEqual([
      ["slack_post_message", "succeeded"],
      ["helm_task_move", "succeeded"],
    ]);
    // The greenlight was audited and fed to the Habit Learner (one approval: not a habit yet).
    expect((await t.rpc("authz.verdicts.list", { threadId: first.threadId })).verdicts[0]).toMatchObject({ verdict: "allow", source: "chat_explicit" });
    await t.daemon.habitLearner.idle();
    expect(t.authz.learnerCalls.length).toBe(1);
    expect(t.authz.learnerCalls[0]!.config.effort).toBe("none");
    expect((await t.rpc("habits.list", {})).habits).toEqual([]);

    // 3. A standing habit created by the owner lets the next teammate request post without asking or judging.
    const { habit } = await t.rpc("habits.upsert", { actionKey: "slack.post_message", targetPattern: "C-SUPPORT", contextSummary: "Support replies in C-SUPPORT", stance: "allow" });
    t.llm.setScript(supportScript);
    const judged = t.authz.judgeCalls.length;
    const ev2 = await slack("UTEAM", "Can you update them again?", "1700000002.000001");
    expect((await t.daemon.runtime.waitForRun(ev2.runId)).status).toBe("completed");
    expect(posted.length).toBe(2);
    expect(t.authz.judgeCalls.length).toBe(judged);
    expect((await t.rpc("authz.verdicts.list", { runId: ev2.runId })).verdicts[0]).toMatchObject({ verdict: "allow", source: "habit", habitId: habit.id });

    // 4. Always ask (veto) wins immediately: the next request goes back to a plain question in chat.
    await t.rpc("habits.setStance", { id: habit.id, stance: "always_ask" });
    const ev3 = await slack("UOTHER", "Post an update too", "1700000003.000001");
    const done3 = await t.daemon.runtime.waitForRun(ev3.runId);
    expect(done3.status).toBe("completed");
    expect(posted.length).toBe(2);
    expect(t.daemon.core.threads.transcript(done3.threadId).at(-1)!.content).toContain("Should I post");
    expect((await t.rpc("authz.verdicts.list", { runId: ev3.runId })).verdicts[0]).toMatchObject({ verdict: "needs_confirmation", source: "owner_veto", habitId: habit.id });
    stream.close();
  });

  test("ephemeral helper side chat auto-archives and posts its result to the Task Board", async () => {
    // Agents no longer clone roles (helm_agent_create is gone); an ephemeral role configured by the owner still auto-archives.
    const { task } = await t.rpc("tasks.create", { title: "Research competitor pricing" });
    t.llm.setScript((req) => (req.system.includes("Find competitor pricing.") ? { text: "Competitor charges $49/mo." } : { text: "ok" }));
    const base = t.daemon.core.getRole("orchestrator")!;
    t.daemon.core.upsertRole({ role: {
      slug: "pricing-scout", name: "Pricing Scout", description: "", kind: "ephemeral", defaultDomain: base.defaultDomain,
      systemInstructions: "Find competitor pricing.", modelConfig: base.modelConfig, allowedTools: base.allowedTools,
      allowedMcpServers: base.allowedMcpServers, policyProfile: base.policyProfile, autoArchiveSideChats: true, isDefaultPack: false,
    } });
    const created = t.daemon.core.createThread({ roleId: t.daemon.core.getRole("pricing-scout")!.id, title: "Pricing Scout", kind: "side_chat", taskId: task.id, autoArchiveOnTaskLand: true });
    await t.rpc("threads.send", { threadId: created.id, content: "Find the price." });
    const scout = t.daemon.core.getRole("pricing-scout")!;
    expect(scout.kind).toBe("ephemeral");
    const threads = (await t.rpc("threads.list", { taskId: task.id })).items as { id: string; roleId: string; status: string }[];
    const scoutThread = threads.find((x) => x.roleId === scout.id)!;
    const scoutRun = await (async () => {
      for (let i = 0; i < 100; i++) {
        const runs = (await t.rpc("runs.list", { threadId: scoutThread.id })).items;
        if (runs[0] && ["completed", "failed"].includes(runs[0].status)) return runs[0];
        await Bun.sleep(20);
      }
      throw new Error("scout run did not finish");
    })();
    expect(scoutRun.status).toBe("completed");
    const after = t.daemon.core.getThread(scoutThread.id)!;
    expect(after.status).toBe("archived");
    expect(t.daemon.core.listTaskMessages(task.id).some((m) => m.content === "Competitor charges $49/mo.")).toBe(true);
  });
});
