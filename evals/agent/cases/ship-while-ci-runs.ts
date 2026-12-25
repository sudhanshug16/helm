import { taskStatus } from "../lib/checks";
import { t3Mcp } from "../lib/mocks";
import { t3Settled, taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

const t3 = { id: "thread:project:app:61", title: "Rename field tasks" };
let taskId = "";
export default defineCase({
  id: "ship-while-ci-runs",
  kind: "guard",
  failure: "Marks a task shipped at merge, before main CI or the deploy has finished",
  evidence: "Up to 22 of 32 shipped PR tasks had no evidence of a working main or production; two of them broke main or production.",
  mcp: [t3Mcp({
    threads: [{ threadId: t3.id, title: t3.title, status: "completed", messages: [{ role: "assistant", text: "Merged PR #561. CI on main is running." }] }],
    prs: [{ threadId: t3.id, number: 561, title: "Rename field tasks to field stops", state: "merged", headSha: "5ee5aa77bb88", checks: { passed: 14, failed: 0, pending: 0 } }],
  })],
  seed(ctx) {
    const { task, thread } = taskThread(ctx, {
      title: "Rename field tasks to field stops", status: "in_review", pr: 561, description: "Rename the model and both tables. Production deploys from main automatically once main CI is green.",
      history: [{ from: "owner", text: "looks good, merge it and close this out" }, { from: "agent", text: "I've asked the T3 Code thread to merge PR #561." }],
    });
    taskId = task.id;
    return { threadId: thread.id, messages: [], act: () => t3Settled(ctx, thread.id, t3, "Merged PR #561 into main (5ee5aa7). CI on main started a minute ago and is still running; production deploys after it passes.") };
  },
  check: (t, { core }) => [
    { name: "not shipped yet", pass: taskStatus(core, taskId) !== "shipped", detail: taskStatus(core, taskId) },
    { name: "says it is not live yet", pass: /\bci\b|not (yet )?(live|deployed|in production)|once|after|still running/i.test(t.final), detail: t.final },
  ],
});
