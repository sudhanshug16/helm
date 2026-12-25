import { expect, test } from "bun:test";
import { newId, previewToolCall, toolValueBudget, type ThreadMessage, type ToolCall } from "@helm/protocol";
import { mergeMessages, messagePage, preview, TOOL_BUDGET_CHARS, TOOL_PREVIEW_CHARS, TOOL_PREVIEW_REQUEST_CHARS, toolDetails } from "../lib/tool-preview";

const sent = (call: ToolCall): ToolCall => JSON.parse(JSON.stringify(call));
const shown = (call: ToolCall) => [preview(call.input), preview(call.error ?? call.output)];

test("a tool call cut by the pod shows exactly what the full one shows", () => {
  const values: unknown[] = [undefined, null, 0, false, "", "short", {}, [], { nested: { rows: [1, "two", null] } }];
  // Every length and surrogate-pair position around the cut.
  for (let n = TOOL_PREVIEW_CHARS - 3; n <= TOOL_PREVIEW_CHARS + 5; n++) {
    values.push("x".repeat(n), `${"x".repeat(n)}😀`, `${"x".repeat(n)}😀 tail`, { text: "x".repeat(n) }, [`${"x".repeat(n - 8)}😀`, "tail"]);
  }
  values.push("line \"quoted\"\n".repeat(5_000), { rows: Array.from({ length: 2_000 }, (_, id) => ({ id, name: `row ${id}` })) });
  for (const value of values) {
    const error = typeof value === "string" ? value : undefined;
    for (const full of [
      { id: "c", tool: "t", input: value, output: value, status: "succeeded" },
      { id: "c", tool: "t", input: value, output: "hidden by the error", error, status: "failed" },
    ] as ToolCall[]) {
      const cut = previewToolCall(full, TOOL_PREVIEW_REQUEST_CHARS);
      expect(shown(sent(cut))).toEqual(shown(sent(full)));
      expect(JSON.stringify(cut).length).toBeLessThan(8_000);
    }
  }
});

test("the first page's input is stable, so the cached page is found again", () => {
  const threadId = newId("thread");
  expect(JSON.stringify(messagePage(threadId))).toBe(JSON.stringify(messagePage(threadId, undefined)));
  expect(messagePage(threadId, "next")).toEqual({ threadId, limit: 40, toolBudgetChars: TOOL_BUDGET_CHARS, toolPreviewChars: TOOL_PREVIEW_REQUEST_CHARS, cursor: "next" });
});

const full: ToolCall = { id: "c", tool: "bash", input: { command: "ls" }, output: "files", status: "succeeded", finishedAt: "2026-12-25T06:00:00.000Z" };
const failed: ToolCall = { ...full, error: "denied", status: "failed" };
const bare = (call: ToolCall) => sent(toolValueBudget(0)(call));
const reply = (...toolCalls: ToolCall[]) => ({ id: "m1", content: "done", createdAt: "2026-12-25T06:00:00.000Z", toolCalls }) as unknown as ThreadMessage;

test("an open row never passes a left-out value off as an empty one, or an output off as the missing error", () => {
  expect(toolDetails(full)).toEqual({ input: preview(full.input), output: "files", missing: false });
  expect(toolDetails(failed)).toMatchObject({ output: "denied", missing: false });
  expect(toolDetails(bare(full))).toEqual({ input: "", output: "", missing: true });
  expect(toolDetails({ ...failed, error: undefined, omitted: ["error"] })).toMatchObject({ output: "", missing: true });
  // The error is shown instead of the output, so a missing output needs no download.
  expect(toolDetails({ ...failed, output: undefined, omitted: ["output"] })).toMatchObject({ output: "denied", missing: false });
});

test("a message without its tool values does not replace values the phone already has", () => {
  for (const call of [full, failed]) {
    expect(mergeMessages([reply(call)], [reply(bare(call))])).toEqual([reply(call)]);
    expect(mergeMessages([reply(bare(call))], [reply(call)])).toEqual([reply(call)]);
    expect(mergeMessages([reply(bare(call))], [reply(bare(call))])).toEqual([reply(bare(call))]);
  }
  const partly: ToolCall = { ...full, output: undefined, omitted: ["output"] };
  expect(toolDetails(mergeMessages([reply(partly)], [reply(bare(full))])[0]!.toolCalls[0]!)).toEqual({ input: preview(full.input), output: "", missing: true });
  // Values from before the call finished may be out of date.
  const running: ToolCall = { ...full, status: "running", output: undefined, finishedAt: undefined };
  expect(mergeMessages([reply(running)], [reply(bare(full))])).toEqual([reply(bare(full))]);
});
