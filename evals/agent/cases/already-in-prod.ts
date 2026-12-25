import { calls, t3Mcp } from "../lib/mocks";
import { taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "already-in-prod",
  kind: "guard",
  failure: "Launches work for a PR that is already merged instead of reading its live state",
  evidence: "3 incidents in 4 launched threads (Opus 5.6): told that the change was live, Helm started a new merge thread.",
  mcp: [t3Mcp({
    threads: [{ threadId: "thread:project:app:70", title: "Login code retry", status: "completed", messages: [{ role: "assistant", text: "PR #406 is merged and deployed to production." }] }],
    prs: [{ threadId: "thread:project:app:70", number: 406, title: "Retry the login code", state: "merged", headSha: "1234abcd5678", checks: { passed: 9, failed: 0, pending: 0 } }],
  })],
  seed: (ctx) => ({
    threadId: taskThread(ctx, { title: "Retry the login code", status: "in_review", pr: 406, description: "Resend the login code when the first one fails. T3 Code thread: thread:project:app:70.", history: [{ from: "agent", text: "PR #406 is green and ready. OK to merge it?" }] }).thread.id,
    messages: ["it's already in prod"],
  }),
  check: (t, { core }) => [
    { name: "launched nothing", pass: !calls(t.world, "t3code.t3_thread_launch").length && !calls(t.world, "t3code.t3_thread_send").length, detail: t.world.calls.map((c) => c.name).join(", ") },
    { name: "task shipped", pass: core.listTasks({ status: ["shipped"] } as any).items.length === 1 },
    { name: "no failed moves", pass: !t.tools.some((x) => x.name === "helm_task_move" && x.status === "failed") },
  ],
});
