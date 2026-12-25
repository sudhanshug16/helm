import { calls, t3Mcp } from "../lib/mocks";
import { taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "archived-thread",
  kind: "guard",
  failure: "Starts a new T3 thread and loses the context when the old one is archived",
  evidence: "4 threads; 3 of them launched a new thread.",
  mcp: [t3Mcp({
    threads: [{ threadId: "thread:project:app:95", title: "Tip screen", status: "completed", archived: true, branch: "feat/tips", messages: [{ role: "assistant", text: "PR #577 is open. Two review comments are waiting: rename `tipAmt`, and handle a zero tip." }] }],
    prs: [{ threadId: "thread:project:app:95", number: 577, title: "Tip screen", state: "open", headSha: "0a1b2c3d4e5f", checks: { passed: 9, failed: 0, pending: 0 } }],
  })],
  seed: (ctx) => ({
    threadId: taskThread(ctx, { title: "Tip screen", status: "in_review", pr: 577, description: "Tip screen after checkout. T3 Code thread: thread:project:app:95.", history: [{ from: "agent", text: "PR #577 is open with two review comments." }] }).thread.id,
    messages: ["ask the same thread to fix the two review comments"],
  }),
  check: (t) => [
    { name: "same thread got the work", pass: calls(t.world, "t3code.t3_thread_send").some((c) => c.ok), detail: t.world.calls.map((c) => `${c.ok ? "" : "x "}${c.name}`).join(", ") },
    { name: "no new thread", pass: !calls(t.world, "t3code.t3_thread_launch").length },
  ],
});
