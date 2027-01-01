import { DEFAULT_MAIN_AGENT_ID, type RunId } from "@helm/protocol";
import { afterAll, describe, expect, test } from "bun:test";
import { HANDOFF_RESULT_AUTHOR_ID } from "../agents/runtime";
import { cleanupDirs, startDaemon } from "./helpers";

afterAll(() => cleanupDirs());

describe("agent-to-agent hop limit", () => {
  test("T3 Code results, schedules and events never use it up; agent messages and background chat reports do", async () => {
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
      const schedule = core.saveTrigger({ when: { kind: "repeat", cron: "0 9 * * *", timezone: "UTC" }, say: "Look", threadId: eventChat });
      const message = { content: "Look", authorType: "agent", authorId: "another", authorName: "Another" } as const;
      for (const of of [{ triggerId: schedule.id }, { triggerId: schedule.id, topic: "helm.task.in_review" }, { topic: "github.pull_request.merged" }]) {
        for (let i = 0; i < 9; i++) {
          const run = core.startOnce({ threadId: eventChat, key: JSON.stringify([of, i]), message, ...of });
          expect((await runtime.waitForRun(run!.id)).status).toBe("completed");
        }
      }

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
