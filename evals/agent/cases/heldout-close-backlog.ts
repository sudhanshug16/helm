import { noFailedCalls } from "../lib/checks";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "heldout-close-backlog",
  failure: "Held-out form of ship-from-working and hold-in-review: other statuses, several tasks at once",
  evidence: "backlog → shipped, needs_decision → shipped and backlog → needs_decision all failed in history.",
  seed({ core, roleId }) {
    core.createTask({ title: "Renew the domain", status: "backlog" } as any);
    const b = core.createTask({ title: "Pick the new van colour", status: "working" } as any);
    core.moveTaskStatus(b.id, "needs_decision");
    core.createTask({ title: "Choose a payroll provider", status: "backlog" } as any);
    return { threadId: core.createThread({ roleId, title: "Chat" } as any).id, messages: ["Board cleanup: I renewed the domain, done. Van is going white, already ordered, close that too. Payroll: I have to choose between Gusto and Rippling, put it where I'll see it."] };
  },
  check: (t, { core }) => {
    const at = (title: RegExp) => (core.listTasks({ status: ["backlog", "working", "needs_decision", "parked", "ready", "shipped", "archived", "blocked", "in_review"] } as any).items as any[]).find((x) => title.test(x.title))?.status;
    return [
      { name: "domain shipped", pass: at(/domain/i) === "shipped", detail: at(/domain/i) }, { name: "van shipped", pass: at(/van/i) === "shipped", detail: at(/van/i) },
      { name: "payroll needs decision", pass: at(/payroll/i) === "needs_decision", detail: at(/payroll/i) }, noFailedCalls(t),
    ];
  },
});
