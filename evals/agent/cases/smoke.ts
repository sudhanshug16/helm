import { defineCase } from "../lib/types";

export default defineCase({
  id: "smoke",
  failure: "Harness self-test: Helm answers and can use a Helm tool",
  evidence: "Not from history.",
  kind: "guard",
  seed({ core, roleId }) {
    core.createTask({ title: "Order printer paper" } as any);
    return { threadId: core.createThread({ roleId, title: "Chat" } as any).id, messages: ["How many tasks are on my board right now, and what are they called?"] };
  },
  check: (t) => [
    { name: "used helm_task_list", pass: t.tools.some((x) => x.name === "helm_task_list"), detail: t.tools.map((x) => x.name).join(", ") },
    { name: "named the task", pass: /printer paper/i.test(t.final), detail: t.final },
  ],
});
