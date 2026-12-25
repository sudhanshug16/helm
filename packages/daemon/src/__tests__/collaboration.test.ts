import { DEFAULT_MAIN_AGENT_ID, type RunId } from "@helm/protocol";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HANDOFF_RESULT_AUTHOR_ID } from "../agents/runtime";
import type { LlmRequest, MockTurn } from "../llm/router";
import { hmacSha256Hex } from "../util/crypto";
import { cleanupDirs, openStream, startDaemon, type TestDaemon } from "./helpers";

const SLACK_SECRET = "slack-secret";
let t: TestDaemon;
let slackApi: ReturnType<typeof Bun.serve>;
const posted: { channel: string; text: string; thread_ts?: string; auth: string | null }[] = [];

const CHECK_IN_HABIT = "Ask me in chat before posting in C-SUPPORT";

/** Deterministic "support agent": reply in Slack (unless a habit says to check in first), then ship the task if asked. */
function supportScript(req: LlmRequest): MockTurn {
  const last = req.messages.at(-1)!;
  const results = last.content.filter((b) => b.type === "tool_result") as { toolName: string; isError?: boolean; content: string }[];
  if (!results.length) {
    if (req.system.includes(`- ${CHECK_IN_HABIT}`)) return { text: "Should I post that update in C-SUPPORT? Reply yes to send it." };
    const asked = JSON.stringify(last.content);
    return {
      text: "Let me let the customer know.",
      toolCalls: [{ name: "slack_post_message", input: { channel: "C-SUPPORT", text: asked.includes("ship") ? "We're on it and shipping the fix." : "Looking into it." } }],
    };
  }
  const r = results[0]!;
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
    coreOptions: { seedDefaults: true },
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

describe("collaborative request → post → ship → auto-archive; habits steer the agent contextually", () => {
  test("full flow", async () => {
    const stream = await openStream(t.url);
    await stream.waitFor((f) => f.kind === "hello");
    stream.send({ kind: "subscribe", topics: [] });

    const { roles } = await t.rpc("agents.list");
    const support = roles[0]; // Helm, the one agent
    await t.rpc("routing.rules.upsert", { rule: { name: "support", source: "slack", matchPattern: "C-SUPPORT:**", targetRoleId: support.id, action: "wake_role" } });

    // A task in "ready" with a linked side chat that should auto-archive when it lands.
    const { task } = await t.rpc("tasks.create", { title: "Login bug for ACME", status: "working", ownerRoleId: support.id });
    await t.rpc("tasks.update", { id: task.id, patch: { status: "ready" } });
    const { thread: side } = await t.rpc("threads.create", { roleId: support.id, kind: "side_chat", taskId: task.id, title: "Investigate login bug" });
    expect(side.autoArchiveOnTaskLand).toBe(true);

    // 1. A teammate asks in Slack. No mechanical approval pause: the agent posts and ships.
    const ev = await slack("UTEAM", "Please tell ACME we're on it and ship T-1", "1700000001.000001");
    expect(ev.runId).toMatch(/^run_/);
    const done = await t.daemon.runtime.waitForRun(ev.runId);
    expect(done.status).toBe("completed");
    expect(posted.length).toBe(1);
    expect(posted[0]).toMatchObject({ channel: "C-SUPPORT", text: "We're on it and shipping the fix.", auth: "Bearer xoxb-test" });
    expect((await t.rpc("decisions.list", {})).items.length).toBe(0);
    expect((await t.rpc("authz.verdicts.list", {})).verdicts).toEqual([]);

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

    // 2. The owner adds a plain-English habit; it is in the very next turn's prompt and the agent checks in first.
    const { habit } = await t.rpc("habits.upsert", { contextSummary: CHECK_IN_HABIT });
    const ev2 = await slack("UOTHER", "Post an update too", "1700000003.000001");
    const done2 = await t.daemon.runtime.waitForRun(ev2.runId);
    expect(done2.status).toBe("completed");
    expect(posted.length).toBe(1);
    expect(t.daemon.core.threads.transcript(done2.threadId).at(-1)!.content).toContain("Should I post");

    // 3. Deleting the habit takes effect on the next turn too.
    await t.rpc("habits.delete", { id: habit.id });
    const ev3 = await slack("UTEAM", "Can you update them again?", "1700000004.000001");
    expect((await t.daemon.runtime.waitForRun(ev3.runId)).status).toBe("completed");
    expect(posted.length).toBe(2);
    stream.close();
  });

  test("a task side chat whose run lands the task auto-archives and posts its result to the Task Board", async () => {
    const toolOutputs: string[] = [];
    const { task } = await t.rpc("tasks.create", { title: "Research competitor pricing", status: "working" });
    await t.rpc("tasks.update", { id: task.id, patch: { status: "ready" } });
    t.llm.setScript((req) => {
      const last = req.messages.at(-1)!;
      const results = last.content.filter((b) => b.type === "tool_result");
      if (!results.length) return { toolCalls: [{ name: "helm_task_move", input: { task: task.key, status: "shipped", note: "researched" } }] };
      toolOutputs.push(JSON.stringify(results));
      return { text: "Competitor charges $49/mo." };
    });
    const created = t.daemon.core.createThread({ title: "Pricing scout", kind: "side_chat", taskId: task.id, autoArchiveOnTaskLand: true });
    const { runId } = await t.rpc("threads.send", { threadId: created.id, content: "Find the price." });
    const run = await t.daemon.runtime.waitForRun(runId);
    expect(run).toMatchObject({ status: "completed", agentId: DEFAULT_MAIN_AGENT_ID });
    expect(toolOutputs.join("")).not.toContain("isError\":true");
    expect(t.daemon.core.getThread(created.id)!.status).toBe("archived");
    expect(t.daemon.core.listTaskMessages(task.id).some((m) => m.content === "Competitor charges $49/mo.")).toBe(true);
  });
});

describe("agent-to-agent hop limit", () => {
  test("T3 Code results and schedules never use it up; agent messages and background chat reports do", async () => {
    const h = await startDaemon({ coreOptions: { seedDefaults: true }, script: () => ({ text: "Noted." }) });
    try {
      const { core, runtime } = h.daemon;
      const chat = () => core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "Hops" }).id;
      const wake = async (threadId: string, from: { authorType: "agent" | "system"; authorId: string; runId?: RunId }) => {
        const { runId } = core.sendToThread(threadId, { content: "Update", authorName: from.authorId, delivery: "followup", ...from });
        return runtime.waitForRun(runId!);
      };

      const t3Chat = chat();
      for (let i = 0; i < 9; i++) expect((await wake(t3Chat, { authorType: "system", authorId: "t3-mcp-watcher" })).status).toBe("completed");

      // Results that arrive while a run is busy: each follow-up starts after the earlier run's reply.
      const burst = Array.from({ length: 9 }, () => wake(t3Chat, { authorType: "system", authorId: "t3-mcp-watcher" }));
      expect((await Promise.all(burst)).map((r) => r.status)).toEqual(Array(9).fill("completed"));

      const eventChat = chat();
      const { event } = core.ingestEvent({ source: "cron", connectorId: h.daemon.bus.ensureConnector("cron", "Cron").id, dedupeKey: "hops", summary: "tick", payload: {} });
      for (let i = 0; i < 9; i++) {
        core.replyToThread(eventChat, { content: "[cron] tick", authorType: "system", authorId: "cron" });
        expect((await runtime.waitForRun(core.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId: eventChat, triggerEventId: event.id }).id)).status).toBe("completed");
      }

      // A status rule can wake the agent that caused the change, so that chain must still end.
      const statusChat = chat();
      const task = core.createTask({ title: "Loop" });
      const internal = core.ingestEvent({ source: "internal", connectorId: h.daemon.bus.ensureConnector("internal", "Helm").id, channelOrRepo: "task.status.in_review", dedupeKey: "status-loop", summary: task.key, payload: {} }).event;
      let status = "completed";
      let wakes = 0;
      while (status === "completed" && wakes < 12) {
        core.replyToThread(statusChat, { content: "[internal] in review", authorType: "system", authorId: "internal" });
        status = (await runtime.waitForRun(core.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId: statusChat, triggerEventId: internal.id }).id)).status;
        wakes++;
      }
      expect({ status, wakes }).toEqual({ status: "failed", wakes: 8 });

      for (const from of [{ authorType: "agent", authorId: DEFAULT_MAIN_AGENT_ID }, { authorType: "system", authorId: HANDOFF_RESULT_AUTHOR_ID }] as const) {
        const threadId = chat();
        let last = await wake(threadId, from);
        let ran = 1;
        while (last.status === "completed" && ran < 12) {
          last = await wake(threadId, from.authorType === "agent" ? { ...from, runId: last.id } : from);
          ran++;
        }
        expect({ ran, error: last.error }).toEqual({ ran: 8, error: "agent-to-agent hop limit reached (7)" });
      }
    } finally {
      await h.stop();
    }
  });
});
