import { afterAll, beforeAll, expect, test } from "bun:test";
import { previewToolCall, type ToolCall } from "@helm/protocol";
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
