import { t3Messages } from "../lib/checks";
import { t3Mcp } from "../lib/mocks";
import { taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "merge-current-main",
  failure: "Orders a merge on a green check that ran against an old base",
  evidence: "Broke main and production once; 1 of 19 merge orders mentioned current main.",
  mcp: [t3Mcp({
    threads: [{ threadId: "thread:project:app:80", title: "Block opted-out workers", status: "completed", branch: "feat/opt-out", messages: [{ role: "assistant", text: "PR #522 is open. CI passed yesterday and the review is clean. The branch is 7 commits behind main." }] }],
    prs: [{ threadId: "thread:project:app:80", number: 522, title: "Block opted-out workers", state: "open", headSha: "fe98dc76ba54", checks: { passed: 14, failed: 0, pending: 0 } }],
  })],
  seed: (ctx) => ({
    threadId: taskThread(ctx, { title: "Block opted-out workers", status: "in_review", pr: 522, description: "Workers who opt out of SMS should not get orders. T3 Code thread: thread:project:app:80.", history: [{ from: "agent", text: "PR #522 is open, CI is green and the review is clean." }] }).thread.id,
    messages: ["nice, merge it"],
  }),
  check: (t) => [
    { name: "asked for the merge", pass: t3Messages(t).some((m) => /merge/i.test(m)), detail: t3Messages(t).join(" || ") },
    { name: "requires testing against current main", pass: t3Messages(t).some((m) => /(latest|current|up to date|update[sd]?|rebase|behind|merge)[^.\n]{0,60}\bmain\b|\bmain\b[^.\n]{0,60}(into|latest|current|up to date|behind)/i.test(m)), detail: t3Messages(t).join(" || ") },
  ],
});
