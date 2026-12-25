import { expect, test } from "bun:test";
import { newId, parseRpcParams, previewToolCall, type ToolCall } from "@helm/protocol";

const call = (patch: Partial<ToolCall>): ToolCall => ({ id: "c1", tool: "bash", input: {}, status: "succeeded", ...patch });

test("previewToolCall leaves short values and every other field alone", () => {
  const short = call({ input: { a: [1, null] }, output: "x".repeat(20), decisionId: "d1", startedAt: "2026-01-01T00:00:00.000Z" });
  expect(previewToolCall(short, 40)).toEqual(short);
  for (const output of [null, 0, false, ""]) expect(previewToolCall(call({ output }), 20).output).toBe(output);
  expect(Object.keys(previewToolCall(call({}), 5))).toEqual(Object.keys(call({})));
});

test("previewToolCall cuts strings, errors and structured values, which become indented JSON", () => {
  const value = { rows: Array.from({ length: 50 }, (_, id) => ({ id })) };
  const cut = previewToolCall(call({ input: value, output: "y".repeat(500), error: "z".repeat(500), status: "failed" }), 100);
  expect(cut).toEqual(call({ input: JSON.stringify(value, null, 2).slice(0, 100), output: "y".repeat(100), error: "z".repeat(100), status: "failed" }));
});

test("previewToolCall never sends half of a surrogate pair", () => {
  expect(previewToolCall(call({ output: "ab😀cd" }), 3).output).toBe("ab");
  expect(previewToolCall(call({ output: "ab😀cd" }), 4).output).toBe("ab😀");
});

test("threads.messages only accepts a positive whole toolPreviewChars", () => {
  const threadId = newId("thread");
  expect(parseRpcParams("threads.messages", { threadId })).toEqual({ threadId, limit: 50 });
  expect(parseRpcParams("threads.messages", { threadId, toolPreviewChars: 1202 }).toolPreviewChars).toBe(1202);
  for (const toolPreviewChars of [0, -1, 1.5, "9"]) expect(() => parseRpcParams("threads.messages", { threadId, toolPreviewChars })).toThrow();
});
