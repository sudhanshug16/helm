import { afterAll, beforeAll, expect, test } from "bun:test";
import { previewToolCall, type ThreadMessage, type ToolCall } from "@helm/protocol";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

let t: TestDaemon;
beforeAll(async () => { t = await startDaemon(); });
afterAll(async () => { await t.stop(); cleanupDirs(); });

const toolCalls: ToolCall[] = [
  { id: "c1", tool: "bash", input: { command: "cat log" }, output: "x".repeat(50_000), status: "succeeded" },
  { id: "c2", tool: "query", input: {}, output: { rows: Array.from({ length: 500 }, (_, id) => ({ id })) }, status: "succeeded" },
];
const cut = toolCalls.map((call) => previewToolCall(call, 100));
const post = (threadId: string) => t.daemon.core.replyToThread(threadId, { content: "done", authorType: "agent", authorId: "agt", toolCalls });

test("threads.messages cuts tool values only when asked, for chats and task threads", async () => {
  const chat = t.daemon.core.createThread({ title: "Chat", kind: "side_chat" });
  const task = t.daemon.core.createTask({ title: "Task" });
  const taskThread = t.daemon.core.createThread({ kind: "task_thread", taskId: task.id });
  for (const { id: threadId } of [chat, taskThread]) {
    post(threadId);
    const full = await t.rpc("threads.messages", { threadId });
    expect(full.items[0].toolCalls).toEqual(toolCalls);
    const preview = await t.rpc("threads.messages", { threadId, toolPreviewChars: 100 });
    expect(preview).toEqual({ ...full, items: [{ ...full.items[0], toolCalls: cut }, ...full.items.slice(1)] });
  }
});

test("with a budget, the newest messages keep their tool values and threads.message has the others", async () => {
  const chat = t.daemon.core.createThread({ title: "Chat", kind: "side_chat" });
  const task = t.daemon.core.createTask({ title: "Task" });
  const taskThread = t.daemon.core.createThread({ kind: "task_thread", taskId: task.id });
  for (const { id: threadId } of [chat, taskThread]) {
    for (let i = 0; i < 3; i++) post(threadId);
    const [newest, ...older] = (await t.rpc("threads.messages", { threadId, toolPreviewChars: 100, toolBudgetChars: 260 })).items as ThreadMessage[];
    expect(newest!.toolCalls).toEqual(cut);
    for (const message of older) {
      const [log, query] = message.toolCalls;
      expect(log).toEqual({ id: "c1", tool: "bash", input: log!.input, status: "succeeded", omitted: log!.omitted, ...(log!.input === null && { inputLine: "command: cat log" }) });
      expect(log!.omitted).toContain("output");
      expect(query!.output).toBeUndefined();
      const { message: loaded } = await t.rpc("threads.message", { threadId, messageId: message.id, toolPreviewChars: 100 });
      expect(loaded).toEqual({ ...message, toolCalls: cut });
      expect((await t.rpc("threads.message", { threadId, messageId: message.id })).message.toolCalls).toEqual(toolCalls);
    }
  }
});

test("a page and one message stay small however many tool calls they hold", async () => {
  const { id: threadId } = t.daemon.core.createThread({ title: "Busy", kind: "side_chat" });
  const calls = Array.from({ length: 60 }, (_, i): ToolCall => ({ id: `c${i}`, tool: "bash", input: { command: "x".repeat(1_500) }, output: "y".repeat(1_500), status: "succeeded" }));
  for (let i = 0; i < 20; i++) {
    const [first, ...others] = calls;
    const toolCalls = [i === 0 ? { ...first!, output: "y".repeat(1_000_000) } : first!, ...others];
    t.daemon.core.replyToThread(threadId, { content: "done", authorType: "agent", authorId: "agt", toolCalls });
  }
  const page = await t.rpc("threads.messages", { threadId, limit: 40, toolPreviewChars: 1202, toolBudgetChars: 100_000 });
  expect(page.items[0].toolCalls[0].omitted).toBeUndefined();
  // Of a call whose values are left out, its row still has one line.
  expect(JSON.stringify(page).length).toBeLessThan(310_000);
  const { message } = await t.rpc("threads.message", { threadId, messageId: page.items.at(-1).id, toolPreviewChars: 1202 });
  expect(message.toolCalls.every((call: ToolCall) => !call.omitted)).toBe(true);
  expect(JSON.stringify(message).length).toBeLessThan(170_000);
});

test("with a row budget, values come whole or are named, and threads.message sends just the call that is opened", async () => {
  const { id: threadId } = t.daemon.core.createThread({ title: "Chat", kind: "side_chat" });
  for (let i = 0; i < 2; i++) post(threadId);
  const [newest, older] = (await t.rpc("threads.messages", { threadId, toolRowBudgetChars: 80_000 })).items as ThreadMessage[];
  expect(newest!.toolCalls).toEqual(toolCalls);
  expect(older!.toolCalls[0]).toEqual({ id: "c1", tool: "bash", input: toolCalls[0]!.input, status: "succeeded", omitted: ["output"] });
  for (const call of toolCalls) {
    const { message } = await t.rpc("threads.message", { threadId, messageId: older!.id, toolCallId: call.id });
    expect(message).toEqual({ ...older, toolCalls: [call] });
  }
  expect((await t.rpc("threads.message", { threadId, messageId: older!.id, toolCallId: "gone" })).message.toolCalls).toEqual([]);
});
