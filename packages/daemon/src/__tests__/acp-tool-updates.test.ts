import { expect, test } from "bun:test";
import type { ToolCall } from "@helm/protocol";
import { AcpRunner, type AcpRunnerOptions } from "../acp/runner";
import { silentLogger } from "../util/log";

/** The real handler of an agent's tool call updates, without a child process. */
function turnOf() {
  const core = { runs: { get: () => undefined } };
  const runner = new AcpRunner({ core, hub: { publish: () => {} }, logger: silentLogger, mcpUrl: () => "", ownerToken: "", clientVersion: "test", env: {} } as unknown as AcpRunnerOptions) as any;
  const turn = { runId: "run_1", thread: { id: "thr_1" }, messageId: "msg_1", text: "", toolCalls: new Map<string, ToolCall>(), toolMeta: new Map(), lastSummaryAt: 0, thinking: false, cancelled: false };
  const update = (fields: object) => runner.onSessionUpdate({ turns: new Map([["s1", turn]]) }, { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "c1", kind: "execute", title: "fetch big", ...fields } });
  return { turn, update, call: () => turn.toolCalls.get("c1")! };
}
const text = (value: string) => [{ type: "content", content: { type: "text", text: value } }];

test("what a running command wrote is kept from its end, until its result is there", () => {
  const { update, call } = turnOf();
  update({ status: "in_progress", content: text(`${"x".repeat(5_000)}\n42% done`) });
  expect(call().output).toEndWith("42% done");
  expect((call().output as string).length).toBeLessThan(2_100);
  update({ status: "completed", content: text("all done"), rawOutput: { output: "ok", exit_code: 0 } });
  expect(call()).toMatchObject({ status: "succeeded", output: { output: "ok", exit_code: 0 } });
  // A late update without a raw result does not replace it.
  update({ status: "completed", content: text("all done") });
  expect(call().output).toEqual({ output: "ok", exit_code: 0 });
  update({ status: "completed", content: [{ type: "diff", path: "a", newText: "b" }] });
  expect(call().output).toEqual({ output: "ok", exit_code: 0 });
});

test("a command the agent reports as failed after the turn was cancelled was stopped", () => {
  const { turn, update, call } = turnOf();
  update({ status: "in_progress" });
  turn.cancelled = true;
  update({ status: "failed" });
  expect(call()).toMatchObject({ status: "stopped", finishedAt: expect.any(String) });
  const other = turnOf();
  other.update({ status: "failed" });
  other.turn.cancelled = true;
  other.update({});
  expect(other.call().status).toBe("failed");
});
