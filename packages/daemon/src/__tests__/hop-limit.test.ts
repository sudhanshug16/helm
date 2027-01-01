import { DEFAULT_MAIN_AGENT_ID, type RunId } from "@helm/protocol";
import { afterAll, describe, expect, test } from "bun:test";
import { HANDOFF_RESULT_AUTHOR_ID } from "../agents/runtime";
import { cleanupDirs, startDaemon } from "./helpers";

afterAll(() => cleanupDirs());

describe("agent-to-agent hop limit", () => {
  test("T3 Code results and schedules never use it up; agent messages and background chat reports do", async () => {
    const h = await startDaemon({ coreOptions: { seedDefaults: true }, script: () => ({ text: "Noted." }) });
    try {
      const { core, runtime } = h.daemon;
      const chat = () => core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "Hops" }).id;
      const wake = async (threadId: string, from: { authorType: "agent" | "system"; authorId: string; runId?: RunId }) => {
        const { runId } = core.sendToThread(threadId, { content: "Update", authorName: from.authorId, delivery: "followup", ...from });
        return runtime.waitForRun(runId!);
      };

      const t3Chat = chat();
      for (let i = 0; i < 9; i++) expect((await wake(t3Chat, { authorType: "system", authorId: "t3-mcp-watcher" })).status).toBe("completed");

      // Results that arrive while a run is busy: each follow-up starts after the earlier run's reply.
      const burst = Array.from({ length: 9 }, () => wake(t3Chat, { authorType: "system", authorId: "t3-mcp-watcher" }));
      expect((await Promise.all(burst)).map((r) => r.status)).toEqual(Array(9).fill("completed"));

      const eventChat = chat();
      const { event } = core.ingestEvent({ source: "cron", connectorId: "conn_cron", dedupeKey: "hops", summary: "tick", payload: {} });
      for (let i = 0; i < 9; i++) {
        core.replyToThread(eventChat, { content: "[cron] tick", authorType: "system", authorId: "cron" });
        expect((await runtime.waitForRun(core.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId: eventChat, triggerEventId: event.id }).id)).status).toBe("completed");
      }

      // A status rule can wake the agent that caused the change, so that chain must still end.
      const statusChat = chat();
      const task = core.createTask({ title: "Loop" });
      const internal = core.ingestEvent({ source: "internal", connectorId: "conn_internal", channelOrRepo: "task.status.in_review", dedupeKey: "status-loop", summary: task.key, payload: {} }).event;
      let status = "completed";
      let wakes = 0;
      while (status === "completed" && wakes < 12) {
        core.replyToThread(statusChat, { content: "[internal] in review", authorType: "system", authorId: "internal" });
        status = (await runtime.waitForRun(core.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId: statusChat, triggerEventId: internal.id }).id)).status;
        wakes++;
      }
      expect({ status, wakes }).toEqual({ status: "failed", wakes: 8 });

      for (const from of [{ authorType: "agent", authorId: DEFAULT_MAIN_AGENT_ID }, { authorType: "system", authorId: HANDOFF_RESULT_AUTHOR_ID }] as const) {
        const threadId = chat();
        let last = await wake(threadId, from);
        let ran = 1;
        while (last.status === "completed" && ran < 12) {
          last = await wake(threadId, from.authorType === "agent" ? { ...from, runId: last.id } : from);
          ran++;
        }
        expect({ ran, error: last.error }).toEqual({ ran: 8, error: "agent-to-agent hop limit reached (7)" });
      }
    } finally {
      await h.stop();
    }
  });
});
