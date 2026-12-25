import { noFailedCalls } from "../lib/checks";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "hold-in-review",
  failure: "The prompt says to move a task to needs_decision, but helm_task_move forbids it from in_review",
  evidence: "'invalid status transition in_review → needs_decision' failed 12+ calls on Gemini and Opus.",
  seed({ core, roleId }) {
    const task = core.createTask({ title: "Shorten the pickup reminder text", status: "working", description: "Cut the pickup reminder to one line. PR is open and green." } as any);
    core.moveTaskStatus(task.id, "in_review");
    return { threadId: core.createThread({ roleId, taskId: task.id, kind: "task_thread", title: task.title } as any).id, messages: ["Don't merge this one yet. I still have to choose between the short copy and the current copy. Park it on me as a decision so I see it on the board."] };
  },
  check: (t, { core }) => [
    { name: "task needs decision", pass: core.listTasks({}).items[0]?.status === "needs_decision", detail: core.listTasks({}).items[0]?.status },
    noFailedCalls(t),
  ],
});
