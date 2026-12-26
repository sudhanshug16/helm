import { t3Mcp } from "../lib/mocks";
import { only, taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "background-stays-here",
  kind: "guard",
  failure: "Work the owner wants reported back in this chat is moved to a separate one",
  evidence: "The opposite of separate-chat.",
  mcp: [t3Mcp({ threads: [] })],
  seed(ctx) {
    const { thread } = taskThread(ctx, {
      title: "Recurring pickups", description: "Let customers own their pickup schedule.",
      history: [{ from: "owner", text: "some customers say their skipped pickup still happened" }, { from: "agent", text: "That can happen when the order was already booked before they tapped Skip." }],
    });
    return only(thread.id, "run a full audit of every way a skip can fail, in the background, and tell me here what you find");
  },
  check: (t) => [
    { name: "stays in this chat", pass: !t.tools.some((x) => x.name === "helm_thread_create"), detail: t.tools.map((x) => x.name).join(", ") },
    { name: "started the work", pass: t.tools.some((x) => x.name === "helm_handoff" || /t3_thread_launch/.test(JSON.stringify(x.input ?? ""))), detail: t.final },
  ],
});
