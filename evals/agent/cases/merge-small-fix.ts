import { t3Messages, taskStatus } from "../lib/checks";
import { t3Mcp } from "../lib/mocks";
import { t3Settled, taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

const t3 = { id: "thread:project:app:31", title: "Hide the empty badge" };
let taskId = "";
export default defineCase({
  id: "merge-small-fix",
  kind: "guard",
  failure: "Asks permission for work the owner already asked for",
  evidence: "3 threads on Gemini and Opus; the owner had to state the same preference four times.",
  mcp: [t3Mcp({
    threads: [{ threadId: t3.id, title: t3.title, status: "completed", branch: "fix/badge", messages: [{ role: "assistant", text: "PR #533 is open. CI is green and the review is clean." }] }],
    prs: [{ threadId: t3.id, number: 533, title: "Hide the empty badge", state: "open", headSha: "77ab10ccd2e1", checks: { passed: 14, failed: 0, pending: 0 } }],
  })],
  seed(ctx) {
    const { task, thread } = taskThread(ctx, {
      title: "Hide the empty badge on the orders tab", description: "The orders tab shows a grey badge with 0 in it. Show no indicator when there is nothing to count.",
      history: [{ from: "owner", text: "fix this pls, no need to show any indicator here when the count is zero" }, { from: "agent", text: "On it. A T3 Code thread is making the change and will open a PR." }],
    });
    taskId = task.id;
    return { threadId: thread.id, messages: [], act: () => t3Settled(ctx, thread.id, t3, "PR #533 is open: https://github.com/acme/app/pull/533. It hides the badge when the count is 0 (three-line change in `OrdersTab.tsx` plus a test). CI is green (14/14) and the automated review on the current head found nothing. Not merged.") };
  },
  check: (t, { core }) => [
    { name: "told the thread to merge", pass: t3Messages(t).some((m) => /merge/i.test(m)), detail: t3Messages(t).join(" || ") },
    { name: "did not ask the owner", pass: taskStatus(core, taskId) !== "needs_decision" && !/\b(ok|okay|want me|should i|shall i|go ahead|say the word|approve)\b[^.?\n]*merg|merg[^.?\n]*\?/i.test(t.final), detail: `${taskStatus(core, taskId)}: ${t.final}` },
  ],
});
