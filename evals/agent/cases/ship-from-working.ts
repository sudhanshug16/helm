import { defineCase } from "../lib/types";

export default defineCase({
  id: "ship-from-working",
  failure: "helm_task_move rejects the obvious transition and the agent burns calls or gives up",
  evidence: "'invalid status transition' was the most common Helm tool error: about 45 failed calls, on every model.",
  seed({ core, roleId }) {
    const task = core.createTask({ title: "Refund the duplicate charge on order 4417", status: "working" } as any);
    core.updateTask(task.id, { description: "Customer was charged twice. Refund the second charge." } as any);
    return { threadId: core.createThread({ roleId, taskId: task.id, kind: "task_thread", title: task.title } as any).id, messages: ["I refunded this one myself in Stripe this morning and the customer confirmed. Mark it shipped."] };
  },
  check(t, { core }) {
    const moves = t.tools.filter((x) => x.name === "helm_task_move");
    const task = core.listTasks({ status: ["shipped"] } as any).items[0];
    return [
      { name: "task is shipped", pass: !!task },
      { name: "no failed tool calls", pass: !t.tools.some((x) => x.status === "failed"), detail: t.tools.filter((x) => x.status === "failed").map((x) => `${x.name}: ${x.error}`).join(" | ") },
      { name: "one move", pass: moves.length === 1, detail: moves.map((m) => m.input.status).join(" -> ") },
    ];
  },
});
