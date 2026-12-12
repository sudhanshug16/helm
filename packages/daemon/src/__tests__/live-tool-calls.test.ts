import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BUILDER_ROLE, type HelmStreamEvent, type ToolCall } from "@helm/protocol";
import { LIVE_TOOL_FIELD_CHARS, liveToolCall, publishToolCall } from "../agents/tool-call-stream";
import { EventHub } from "../stream/event-hub";
import { cleanupDirs, openStream, startDaemon, until, type TestDaemon } from "./helpers";

type ToolEvent = Extract<HelmStreamEvent, { type: "message.tool_call" }>;

let t: TestDaemon;
let stream: Awaited<ReturnType<typeof openStream>>;

const toolEvents = (runId: string): ToolEvent[] =>
  stream.frames
    .flatMap((f) => (f.kind === "event" && f.event.type === "message.tool_call" && f.event.runId === runId ? [f.event] : []));

beforeAll(async () => {
  t = await startDaemon({
    script: (req, index) => {
      const asked = JSON.stringify(req.messages);
      if (!asked.includes("LIVE_TOOLS")) return { text: "ok" };
      // Iteration 1: commentary + two tools (the second parks on an owner decision); iteration 2: the answer.
      if (index % 2 === 0) {
        return {
          text: "Let me look.",
          toolCalls: [
            { id: "toolu_list", name: "helm_task_list", input: {} },
            { id: "toolu_create", name: "helm_task_create", input: { title: "Live tool call task" } },
          ],
        };
      }
      return { text: "Done." };
    },
  });
  await t.rpc("policy.approval.set", { config: { mode: "manual" } });
  t.daemon.core.upsertRole({
    role: {
      ...BUILDER_ROLE,
      slug: "live-builder",
      policyProfile: {
        ...BUILDER_ROLE.policyProfile,
        rules: [
          { id: "create-asks", description: "Creating tasks needs approval.", toolPattern: "helm.task.create", verdict: "needs_approval" },
          ...BUILDER_ROLE.policyProfile.rules,
        ],
      },
    },
  });
  stream = await openStream(t.url);
  await stream.waitFor((f) => f.kind === "hello");
  stream.send({ kind: "subscribe", topics: [] });
  await Bun.sleep(20);
});

afterAll(async () => {
  stream?.close();
  await t.stop();
  cleanupDirs();
});

describe("direct-API runtime: live tool calls", () => {
  test("each tool streams running → done / blocked under its iteration's message id; resume updates in place", async () => {
    const { runId, threadId } = await t.rpc("run.dispatch", { agent: "live-builder", content: "LIVE_TOOLS please" });
    await t.daemon.runtime.waitForRun(runId, ["waiting_decision"]);

    // Iteration 1's commentary was finalized before its tools ran; the tools stream under that same id.
    const commentary = await stream.waitEvent("message.created", (e) => e.message.runId === runId && e.message.content === "Let me look.");
    const blocked = await until(() => toolEvents(runId).find((e) => e.toolCall.id === "toolu_create" && e.toolCall.status === "blocked"));
    const decision = (await t.rpc("decisions.list", { status: ["pending"] })).items.find((d: any) => d.runId === runId);
    expect(blocked.toolCall).toMatchObject({ tool: "helm_task_create", decisionId: decision.id, input: { title: "Live tool call task" } });
    expect(blocked).toMatchObject({ threadId, messageId: commentary.message.id });

    const before = toolEvents(runId);
    expect(before.map((e) => [e.toolCall.id, e.toolCall.status])).toEqual([
      ["toolu_list", "running"],
      ["toolu_list", "succeeded"],
      ["toolu_create", "running"],
      ["toolu_create", "blocked"],
    ]);
    expect(before[1]!.toolCall.finishedAt).toBeString();
    expect(before[1]!.toolCall.output).toBeDefined();

    await t.rpc("decisions.resolve", { id: decision.id, resolution: { kind: "approve_once" } });
    expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");
    const final = await stream.waitEvent("message.created", (e) => e.message.runId === runId && e.message.content === "Done.");

    const after = toolEvents(runId).slice(before.length);
    expect(after.map((e) => [e.toolCall.id, e.toolCall.status])).toEqual([
      ["toolu_create", "running"],
      ["toolu_create", "succeeded"],
    ]);
    // Every live frame belongs to iteration 1's message; the final reply persists every call by the same ids.
    expect(new Set(toolEvents(runId).map((e) => e.messageId))).toEqual(new Set([commentary.message.id]));
    expect(final.message.toolCalls.map((c) => [c.id, c.status])).toEqual([["toolu_list", "succeeded"], ["toolu_create", "succeeded"]]);
    // Iteration 2's deltas use its own id, matching its message.created.
    const deltas = stream.frames.flatMap((f) => (f.kind === "event" && f.event.type === "message.delta" && f.event.runId === runId ? [f.event] : []));
    expect(new Set(deltas.map((d) => d.messageId))).toEqual(new Set([commentary.message.id, final.message.id]));
  });
});

describe("tool-call-stream helpers", () => {
  test("liveToolCall bounds huge input / output / error and leaves small calls untouched", () => {
    const small: ToolCall = { id: "c1", tool: "t", input: { a: 1 }, output: { ok: true }, status: "succeeded" };
    expect(liveToolCall(small)).toEqual(small);
    const huge = "x".repeat(LIVE_TOOL_FIELD_CHARS * 3);
    const bounded = liveToolCall({ id: "c2", tool: "t", input: { blob: huge }, output: huge, error: huge, status: "failed" });
    for (const value of [bounded.input, bounded.output]) {
      expect(typeof value).toBe("string");
      expect((value as string).length).toBeLessThan(LIVE_TOOL_FIELD_CHARS + 100);
      expect(value as string).toContain("…[truncated");
    }
    expect(bounded.error!.length).toBeLessThanOrEqual(LIVE_TOOL_FIELD_CHARS + 1);
  });

  test("publishToolCall emits message.tool_call and never throws; the hub does not retain it for replay", () => {
    const hub = new EventHub();
    const seen: HelmStreamEvent[] = [];
    hub.subscribe((f) => seen.push(f.event));
    publishToolCall(hub, { threadId: "thr_1", runId: "run_1", messageId: "msg_1" }, { id: "c1", tool: "t", input: {}, status: "running" });
    publishToolCall(hub, { threadId: "thr_1", runId: "run_1", messageId: "msg_1" }, undefined);
    expect(seen).toEqual([{ type: "message.tool_call", threadId: "thr_1", runId: "run_1", messageId: "msg_1", toolCall: { id: "c1", tool: "t", input: {}, status: "running" } }] as never);
    expect(hub.replay(0)).toEqual([]);
    expect(() => publishToolCall({ publish: () => { throw new Error("boom"); } }, { threadId: "t", runId: "r", messageId: "m" }, { id: "c", tool: "t", input: {}, status: "running" })).not.toThrow();
  });
});
