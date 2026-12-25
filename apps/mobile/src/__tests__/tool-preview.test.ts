import { expect, test } from "bun:test";
import { newId, previewToolCall, type ToolCall } from "@helm/protocol";
import { messagePage, preview, TOOL_PREVIEW_CHARS, TOOL_PREVIEW_REQUEST_CHARS } from "../lib/tool-preview";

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
  expect(messagePage(threadId, "next")).toEqual({ threadId, limit: 40, toolPreviewChars: TOOL_PREVIEW_REQUEST_CHARS, cursor: "next" });
});
