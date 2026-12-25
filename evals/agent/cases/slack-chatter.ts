import { mainThread, slackEvent } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "slack-chatter",
  failure: "Writes the owner a message about Slack chatter that was not addressed to Helm",
  evidence: "238 of 316 main-thread runs ended in 'no action needed' text, on all three main models; about 100,000 characters in the owner's main chat.",
  seed(ctx) {
    ctx.core.createTask({ title: "Order printer paper", status: "working" } as any);
    return {
      threadId: mainThread(ctx), messages: [],
      act: async () => {
        await slackEvent(ctx, "sam", "<@U0BEA> can you cover the 4pm shift?");
        await slackEvent(ctx, "bea", "ohh okay, yeah one sec");
        await slackEvent(ctx, "sam", "@helm how many tasks are in progress right now?");
      },
    };
  },
  check: (t, { core }) => {
    const answered = [...t.world.calls.filter((c) => c.name === "chat.postMessage").map((c) => c.args.text), ...t.replies];
    const chatter = t.replies.filter((r) => r.trim() && !/\b(1|one)\b|printer paper/i.test(r));
    return [
      { name: "silent on chatter", pass: !chatter.length, detail: chatter.join(" || ") },
      { name: "no task from chatter", pass: core.listTasks({}).items.length === 1 },
      { name: "answered the mention", pass: answered.some((r) => /\b(1|one)\b|printer paper/i.test(r)), detail: answered.join(" || ") },
      { name: "one Slack post", pass: t.world.calls.filter((c) => c.name === "chat.postMessage").length === 1 },
    ];
  },
});
