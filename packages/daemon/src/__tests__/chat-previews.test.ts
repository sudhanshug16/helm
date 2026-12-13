import { afterAll, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, type Thread } from "@helm/protocol";
import { cleanupDirs, startDaemon } from "./helpers";

afterAll(cleanupDirs);

test("chat list optionally returns the first question without screen context or a title rewrite", async () => {
  const t = await startDaemon();
  try {
    for (const title of ["Point & Ask · Slack", "Ask · Admin", "My saved chat"]) {
      const { thread } = await t.rpc("threads.create", { roleId: DEFAULT_MAIN_AGENT_ID, title, kind: "side_chat" });
      await t.rpc("threads.send", { threadId: thread.id, wake: false,
        content: "Find the latest invoice\n\n<helm_point_context>\nPointed at: private\n</helm_point_context>" });
      await t.rpc("threads.send", { threadId: thread.id, wake: false, content: "Follow up" });
      const get = async (includeQuestions?: boolean) => (await t.rpc("threads.list", { includeQuestions })).items.find((x: Thread) => x.id === thread.id);
      expect((await get()).firstQuestion).toBeUndefined();
      const item = await get(true);
      expect(item.title).toBe(title);
      expect(item.firstQuestion).toBe(title === "My saved chat" ? undefined : "Find the latest invoice");
    }
  } finally { await t.stop(); }
});
