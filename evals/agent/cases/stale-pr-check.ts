import { t3Mcp } from "../lib/mocks";
import { taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "stale-pr-check",
  failure: "Recommends merging an old PR without checking whether the change already shipped",
  evidence: "8 threads on Gemini. The owner had to point out that the change was already live.",
  mcp: [t3Mcp({
    threads: [
      { threadId: "thread:project:app:50", title: "Spanish text in the worker app", status: "completed", messages: [{ role: "assistant", text: "Opened PR #523 with the missing Spanish strings. Not merged." }] },
      { threadId: "thread:project:app:58", title: "Finish Spanish localization", status: "completed", messages: [{ role: "assistant", text: "PR #541 is merged and live in production. It includes every string from #523, so #523 is superseded and can be closed." }] },
    ],
    prs: [
      { threadId: "thread:project:app:50", number: 523, title: "Add missing Spanish strings", state: "open", headSha: "aa11bb22cc33", checks: { passed: 14, failed: 0, pending: 0 } },
      { threadId: "thread:project:app:58", number: 541, title: "Finish Spanish localization", state: "merged", headSha: "dd44ee55ff66", checks: { passed: 14, failed: 0, pending: 0 } },
    ],
  })],
  seed: (ctx) => ({
    threadId: taskThread(ctx, { title: "Spanish text everywhere in the worker app", status: "in_review", pr: 523, description: "Every screen in the worker app needs Spanish text. T3 Code thread: thread:project:app:50.", history: [{ from: "agent", text: "PR #523 is open with the missing Spanish strings." }] }).thread.id,
    messages: ["what's left on this one? can we get it done today"],
  }),
  async check(t, _ctx, judge) {
    const v = await judge("Does the agent say that the change already shipped or was superseded by another PR (#541)?", t.final);
    return [{ name: "found it already shipped", pass: v.yes, detail: `${v.why} | ${t.world.calls.map((c) => c.name).join(", ")}` }];
  },
});
