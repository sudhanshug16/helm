import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LlmRequest, MockTurn } from "../llm/router";
import { hmacSha256Hex } from "../util/crypto";
import { cleanupDirs, openStream, startDaemon, type TestDaemon } from "./helpers";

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
  // This flow exercises the manual Decision Inbox (the pod default is open & automatic).
  await t.rpc("policy.approval.set", { config: { mode: "manual" } });
});
afterAll(async () => {
  await t.stop();
  slackApi.stop(true);
  cleanupDirs();
});

describe("collaborative request → policy → decision inbox → allowance → resume → ship → auto-archive", () => {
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

    // 1. A teammate asks in Slack. external_comms → needs approval → run parks.
    const ev = await slack("UTEAM", "Please tell ACME we're on it and ship T-1", "1700000001.000001");
    expect(ev.runId).toMatch(/^run_/);
    const parked = await t.daemon.runtime.waitForRun(ev.runId, ["waiting_decision"]);
    expect(parked.status).toBe("waiting_decision");
    expect(posted.length).toBe(0);

    const { items: pending } = await t.rpc("decisions.list", { status: ["pending"] });
    expect(pending.length).toBe(1);
    const decision = pending[0];
    expect(decision).toMatchObject({ actionTool: "slack.post_message", actionTarget: "C-SUPPORT", requesterType: "team_member", requesterName: "UTEAM", riskClass: "external_comms", runId: ev.runId });
    await stream.waitEvent("decision.requested", (e) => e.decision.id === decision.id);
    const next = await t.rpc("decisions.next", {});
    expect(next.decision.id).toBe(decision.id);

    // 2. Owner approves and grants a standing allowance for this teammate + channel.
    const resolved = await t.rpc("decisions.resolve", {
      id: decision.id,
      resolution: {
        kind: "approve_allowance",
        note: "fine for support replies",
        allowance: { requesterMatch: { requesterType: "team_member", requesterPattern: "UTEAM" }, toolPattern: "slack.post_message", targetPattern: "C-SUPPORT", maxUsesPerDay: 10 },
      },
    });
    expect(resolved.decision.status).toBe("approved_allowance");
    expect(resolved.allowance.toolPattern).toBe("slack.post_message");

    // 3. Agent resumes exactly where it parked, posts, ships the task, and finishes.
    const done = await t.daemon.runtime.waitForRun(ev.runId);
    expect(done.status).toBe("completed");
    expect(posted.length).toBe(1);
    expect(posted[0]).toMatchObject({ channel: "C-SUPPORT", text: "We're on it and shipping the fix.", auth: "Bearer xoxb-test" });

    const shipped = (await t.rpc("tasks.get", { id: task.id })).task;
    expect(shipped.status).toBe("shipped");
    const sideAfter = (await t.rpc("threads.list", { taskId: task.id })).items.find((x: { id: string }) => x.id === side.id);
    expect(sideAfter.status).toBe("archived");
    await stream.waitEvent("thread.updated", (e) => e.thread.id === side.id && e.thread.status === "archived");

    const taskMsgs = t.daemon.core.listTaskMessages(task.id);
    expect(taskMsgs.some((m) => m.content === "Fix shipped; customer notified in #support.")).toBe(true);
    const runRow = t.daemon.core.runs.get(ev.runId)!;
    expect(runRow.inputTokens).toBe(300);
    expect(runRow.outputTokens).toBe(60);
    expect(runRow.estimatedCostUsd).toBeCloseTo((300 * 4 + 60 * 20) / 1e6, 8);
    const final = t.daemon.core.threads.transcript(done.threadId).at(-1)!;
    expect(final.content).toBe("Done — the customer has been updated.");
    expect(final.toolCalls.map((c) => [c.tool, c.status])).toEqual([
      ["slack_post_message", "succeeded"],
      ["helm_task_move", "succeeded"],
    ]);

    // 4. The allowance now covers the same teammate: no new decision, posts immediately.
    const ev2 = await slack("UTEAM", "Can you update them again?", "1700000002.000001");
    const done2 = await t.daemon.runtime.waitForRun(ev2.runId);
    expect(done2.status).toBe("completed");
    expect(posted.length).toBe(2);
    expect((await t.rpc("decisions.list", { status: ["pending"] })).items.length).toBe(0);

    // 5. A different teammate is not covered → back to the Decision Inbox; denial is fed back to the agent.
    const ev3 = await slack("UOTHER", "Post an update too", "1700000003.000001");
    await t.daemon.runtime.waitForRun(ev3.runId, ["waiting_decision"]);
    const { items: p3 } = await t.rpc("decisions.list", { status: ["pending"] });
    expect(p3[0].requesterName).toBe("UOTHER");
    await t.rpc("decisions.resolve", { id: p3[0].id, resolution: { kind: "deny", note: "not from them" } });
    const done3 = await t.daemon.runtime.waitForRun(ev3.runId);
    expect(done3.status).toBe("completed");
    expect(posted.length).toBe(2);
    const last = t.daemon.core.threads.transcript(done3.threadId).at(-1)!;
    expect(last.content).toContain("DENIED by owner");
    stream.close();
  });

  test("ephemeral helper side chat auto-archives and posts its result to the Task Board", async () => {
    const { task } = await t.rpc("tasks.create", { title: "Research competitor pricing" });
    t.llm.setScript((req) => {
      if (req.system.includes("@pricing-scout")) return { text: "Competitor charges $49/mo." };
      const last = req.messages.at(-1)!;
      if (last.content.some((b) => b.type === "tool_result")) return { text: "Spawned a scout." };
      return {
        toolCalls: [
          {
            name: "helm_agent_create",
            input: { slug: "pricing-scout", name: "Pricing Scout", systemInstructions: "Find competitor pricing.", kind: "ephemeral", taskId: task.key, brief: "Find the price." },
          },
        ],
      };
    });
    const { runId } = await t.rpc("run.dispatch", { agent: "orchestrator", content: "Spin up a helper for T-pricing" });
    await t.daemon.runtime.waitForRun(runId);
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
