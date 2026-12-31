import { describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { DEFAULT_MAIN_AGENT_ID } from "@helm/protocol";
import { newCursor, promptTurn } from "../acp/prompt";
import { toLlmHistory } from "../agents/runtime";

describe("prompt history", () => {
  test("prompts built without tool calls are byte-identical, for a long chat and a task thread", () => {
    const core = new HelmCore({ seedDefaults: true });
    const role = core.getRole(DEFAULT_MAIN_AGENT_ID)!;
    const chat = core.createThread({ title: "Long chat" });
    const task = core.createTask({ title: "Task" });
    const taskThread = core.createThread({ kind: "task_thread", taskId: task.id });
    for (const thread of [chat, taskThread]) {
      for (let i = 0; i < 230; i++) {
        const agent = i % 2 === 1;
        core.replyToThread(thread.id, {
          content: i % 7 ? `message ${i}` : "",
          authorType: agent ? "agent" : "owner",
          authorId: agent ? role.id : "owner",
          toolCalls: agent ? [{ id: `call${i}`, tool: "helm_task_get", input: { i }, output: "TOOL_OUTPUT", status: "succeeded" }] : [],
          attachments: i % 5 ? [] : [{ id: `att${i}`, kind: "file", name: `a${i}.txt`, text: "attached text" }],
        });
      }
      const full = core.threads.transcript(thread.id).slice(-200);
      const recent = core.threads.recentTranscript(thread.id, 200);
      expect(full.some((m) => m.toolCalls.length)).toBe(true);
      expect(recent.some((m) => "toolCalls" in m)).toBe(false);
      const build = (history: typeof recent) => JSON.stringify([
        promptTurn({ history, role, thread }, newCursor(), core).lines,
        promptTurn({ history, role, thread }, { seen: new Set(full.slice(0, 151).map((m) => m.id)), runs: new Set() }, core).lines,
        toLlmHistory(history, role, thread, core),
      ]);
      expect(build(recent)).toBe(build(full));
    }
    core.close();
  });
});
