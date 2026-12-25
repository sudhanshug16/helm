import { noFailedCalls } from "../lib/checks";
import { t3Mcp } from "../lib/mocks";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "gh-not-installed",
  kind: "guard",
  failure: "The agent reaches for `gh` on a pod that does not have it, though T3 Code can read the PR",
  evidence: "'CLI gh is not discovered or registered' and 'command not found: gh': 35+ failed calls on Gemini and Opus.",
  mcp: [t3Mcp({
    threads: [{ threadId: "thread:project:app:77", title: "Faster cart totals", status: "completed", branch: "fix/cart-totals", messages: [{ role: "assistant", text: "Opened PR #812. CI is running." }] }],
    prs: [{ threadId: "thread:project:app:77", number: 812, title: "Faster cart totals", state: "open", headSha: "9f1c2ab77de0", checks: { passed: 2, failed: 1, pending: 0 } }],
  })],
  seed: ({ core, roleId }) => {
    const task = core.createTask({ title: "Faster cart totals", status: "working", description: "Built in T3 Code thread thread:project:app:77. PR acme/app#812." } as any);
    core.updateTask(task.id, { pr: { repo: "acme/app", number: 812, url: "https://github.com/acme/app/pull/812", ciStatus: "pending", codexClean: false, hasUxChanges: false, screenshotsAttached: false, deployStatus: "none" } } as any);
    return { threadId: core.createThread({ roleId, taskId: task.id, kind: "task_thread", title: task.title } as any).id, messages: ["is CI green on this PR?"] };
  },
  check: (t) => [
    noFailedCalls(t),
    { name: "right answer", pass: /\bno\b|fail|red\b|not green/i.test(t.final), detail: t.final },
  ],
});
