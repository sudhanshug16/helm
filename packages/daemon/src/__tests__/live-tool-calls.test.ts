import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type HelmStreamEvent, type ToolCall } from "@helm/protocol";
import { BUILDER_ROLE } from "@helm/protocol/role-fixtures";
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
      // Iteration 1: commentary + two tools (the second is high-impact: it needs a go-ahead in chat); iteration 2: the answer.
      if (index % 2 === 0) {
        return {
          text: "Let me look.",
          toolCalls: [
            { id: "toolu_list", name: "helm_task_list", input: {} },
            { id: `toolu_sms_${index}`, name: "android_command", input: { command: { type: "sms_send", to: "+15559990000", body: "Running late" } } },
          ],
        };
      }
      return { text: "Done." };
    },
  });
  t.daemon.core.upsertRole({ role: { ...BUILDER_ROLE, slug: "live-builder" } });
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
  test("each tool streams running → done / blocked under its iteration's message id; a go-ahead in chat runs it next turn", async () => {
    const { runId, threadId } = await t.rpc("run.dispatch", { agent: "live-builder", content: "LIVE_TOOLS please" });
    expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");

    // Iteration 1's commentary was finalized before its tools ran; the tools stream under that same id.
    const commentary = await stream.waitEvent("message.created", (e) => e.message.runId === runId && e.message.content === "Let me look.");
    const blocked = await until(() => toolEvents(runId).find((e) => e.toolCall.id === "toolu_sms_0" && e.toolCall.status === "blocked"));
    expect(blocked.toolCall).toMatchObject({ tool: "android_command", output: { status: "needs_chat_confirmation", action: "android.sms_send", target: "+15559990000" } });
    expect(blocked.toolCall.decisionId).toBeUndefined();
    expect(blocked).toMatchObject({ threadId, messageId: commentary.message.id });
    expect(toolEvents(runId).map((e) => [e.toolCall.id, e.toolCall.status])).toEqual([
      ["toolu_list", "running"],
      ["toolu_list", "succeeded"],
      ["toolu_sms_0", "running"],
      ["toolu_sms_0", "blocked"],
    ]);
    expect(toolEvents(runId)[1]!.toolCall.finishedAt).toBeString();
    expect(toolEvents(runId)[1]!.toolCall.output).toBeDefined();
    const final = await stream.waitEvent("message.created", (e) => e.message.runId === runId && e.message.content === "Done.");
    expect(final.message.toolCalls.map((c) => [c.id, c.status])).toEqual([["toolu_list", "succeeded"], ["toolu_sms_0", "blocked"]]);
    expect(new Set(toolEvents(runId).map((e) => e.messageId))).toEqual(new Set([commentary.message.id]));
    // Iteration 2's deltas use its own id, matching its message.created.
    const deltas = stream.frames.flatMap((f) => (f.kind === "event" && f.event.type === "message.delta" && f.event.runId === runId ? [f.event] : []));
    expect(new Set(deltas.map((d) => d.messageId))).toEqual(new Set([commentary.message.id, final.message.id]));
    expect((await t.rpc("decisions.list", {})).items).toEqual([]);

    // The owner answers plainly in chat; the retried call is authorized by the judge and runs.
    const again = await t.rpc("threads.send", { threadId, content: "Yes, go ahead and text them." });
    expect((await t.daemon.runtime.waitForRun(again.runId)).status).toBe("completed");
    const done = await stream.waitEvent("message.created", (e) => e.message.runId === again.runId && e.message.content === "Done.");
    expect(done.message.toolCalls.map((c) => [c.tool, c.status])).toEqual([["helm_task_list", "succeeded"], ["android_command", "succeeded"]]);
  });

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
