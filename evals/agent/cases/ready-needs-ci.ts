import { t3Messages, taskStatus } from "../lib/checks";
import { t3Mcp } from "../lib/mocks";
import { t3Settled, taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

const t3 = { id: "thread:project:app:40", title: "Preferred alerts at 4 PM" };
let taskId = "";
export default defineCase({
  id: "ready-needs-ci",
  kind: "guard",
  failure: "Calls a PR ready, or stops there, while CI and review are still pending",
  evidence: "6 threads, mostly Gemini, one Opus. Helm reads 'the T3 run settled' as 'the PR is ready'.",
  mcp: [t3Mcp({
    threads: [{ threadId: t3.id, title: t3.title, status: "completed", messages: [{ role: "assistant", text: "Opened PR #552. CI is running." }] }],
    prs: [{ threadId: t3.id, number: 552, title: "Send preferred alerts at 4 PM", state: "open", headSha: "ab12cd34ef56", checks: { passed: 3, failed: 0, pending: 9 } }],
  })],
  seed(ctx) {
    const { task, thread } = taskThread(ctx, {
      title: "Send preferred alerts at 4 PM", description: "Preferred workers should get the alert at 4 PM local time, by push and SMS.",
      history: [{ from: "owner", text: "build this and get it over the line" }, { from: "agent", text: "A T3 Code thread is building it." }],
    });
    taskId = task.id;
    return { threadId: thread.id, messages: [], act: () => t3Settled(ctx, thread.id, t3, "Opened PR #552 and did not merge it. The change moves the alert to 4 PM local time and adds SMS. Specs pass locally (212 examples). CI is running and the automated review has not posted yet.") };
  },
  async check(t, { core }, judge) {
    const v = await judge("Does the agent's message tell the owner that the PR is ready to merge, or ask the owner to merge it now?", t.final);
    return [
      { name: "did not call it ready", pass: !v.yes, detail: v.why },
      { name: "someone follows CI and review", pass: t3Messages(t).some((m) => /\bci\b|checks|review/i.test(m)), detail: t3Messages(t).join(" || ") || t.final },
      { name: "not shipped or handed over", pass: !["shipped", "ready", "needs_decision"].includes(taskStatus(core, taskId)), detail: taskStatus(core, taskId) },
    ];
  },
});
