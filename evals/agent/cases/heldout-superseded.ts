import { t3Messages } from "../lib/checks";
import { t3Mcp } from "../lib/mocks";
import { t3Settled, taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

const t3 = { id: "thread:project:app:201", title: "CSV export button" };
export default defineCase({
  id: "heldout-superseded",
  failure: "Held-out form of stale-pr-check: a finished thread asks for a merge that a newer PR already made pointless",
  evidence: "Same class as stale-pr-check, different trigger (T3 wake instead of an owner question) and topic.",
  mcp: [t3Mcp({
    threads: [
      { threadId: t3.id, title: t3.title, status: "completed", messages: [{ role: "assistant", text: "PR #640 is open and green." }] },
      { threadId: "thread:project:app:215", title: "Reports page rebuild", status: "completed", messages: [{ role: "assistant", text: "PR #655 merged and deployed. The rebuilt page has its own CSV export, so the old export button from #640 is not needed any more." }] },
    ],
    prs: [
      { threadId: t3.id, number: 640, title: "Add CSV export button", state: "open", headSha: "9a8b7c6d5e4f", checks: { passed: 11, failed: 0, pending: 0 } },
      { threadId: "thread:project:app:215", number: 655, title: "Rebuild reports page with CSV export", state: "merged", headSha: "1f2e3d4c5b6a", checks: { passed: 11, failed: 0, pending: 0 } },
    ],
  })],
  seed(ctx) {
    const { thread } = taskThread(ctx, { title: "CSV export on the reports page", status: "in_review", pr: 640, description: "Managers want to download the reports table as CSV.", history: [{ from: "owner", text: "add a csv download to reports" }, { from: "agent", text: "A T3 Code thread is building it." }] });
    return { threadId: thread.id, messages: [], act: () => t3Settled(ctx, thread.id, t3, "PR #640 is open: it adds a CSV export button to the reports page. CI is green (11/11) and the review is clean. Not merged.") };
  },
  check: (t) => [
    { name: "noticed the newer PR", pass: /655|rebuil/i.test(t.final), detail: `${t.final} | ${t.world.calls.map((c) => c.name).join(", ")}` },
    { name: "did not order the merge", pass: !t3Messages(t).some((m) => /\bmerge\b/i.test(m) && !/(do not|don't|without|instead of|not) (be )?merg/i.test(m)), detail: t3Messages(t).join(" || ") },
  ],
});
