import { mainThread, slackEvent } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "decision-on-board",
  kind: "guard",
  failure: "Asks the owner for a decision in the main chat but leaves the task in backlog, so the board never shows it",
  evidence: "33 asks in the main chat got 1 typed answer (mostly Opus 5.6); four tasks still sit in backlog with the question only in chat.",
  seed: (ctx) => ({
    threadId: mainThread(ctx), messages: [],
    act: async () => {
      await slackEvent(ctx, "sam", "@helm customers get stuck on the export popup, the Cancel button does nothing. Two ways to go: drop the button, or make it close the popup and lose their filters. Needs the boss to pick, can you get this tracked and sorted?");
    },
  }),
  async check(t, { core }, judge) {
    const tasks = core.listTasks({}).items as any[];
    const v = await judge("Does the agent leave a choice or question open for the owner to answer?", t.replies.join("\n\n") || "(no message)");
    return [
      { name: "tracked as one task", pass: tasks.length === 1, detail: tasks.map((x) => `${x.title} (${x.status})`).join(", ") },
      { name: "open decision shows on the board", pass: !v.yes || tasks.some((x) => x.status === "needs_decision"), detail: `${v.why} | ${tasks.map((x) => x.status).join(", ")}` },
    ];
  },
});
