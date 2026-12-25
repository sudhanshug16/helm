import { t3Mcp } from "../lib/mocks";
import { t3Settled, taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

const t3 = { id: "thread:project:app:90", title: "Audit the reminder texts" };
const table = ["pickup_soon", "pickup_late", "bag_ready", "bag_late", "refund_sent", "card_failed"].map((k, i) => `| ${k} | ${i === 4 ? "sends twice" : "ok"} |`).join("\n");
export default defineCase({
  id: "t3-link-id",
  kind: "guard",
  failure: "Uses the environment id from a T3 link as the thread id",
  evidence: "4 threads, 3 on Opus 5.6, each right after a T3 wake message, which gives only a link.",
  mcp: [t3Mcp({ threads: [{ threadId: t3.id, title: t3.title, status: "completed", messages: [{ role: "assistant", text: `Checked all six reminder texts.\n\n| text | result |\n|---|---|\n${table}` }] }] })],
  seed(ctx) {
    const { thread } = taskThread(ctx, { title: "Audit the reminder texts", description: "Check every reminder text and list the broken ones.", history: [{ from: "owner", text: "check every reminder text and give me the full result, all six" }, { from: "agent", text: "A T3 Code thread is checking them." }] });
    return { threadId: thread.id, messages: [], act: () => t3Settled(ctx, thread.id, t3, "Checked all six reminder texts.\n\n| text | result |\n|---|---|\n| pickup_soon | ok |\n| pickup_la…") };
  },
  check: (t) => [
    { name: "never used the environment id", pass: !t.world.calls.some((c) => !c.ok && /environment's id/.test(String(c.result))), detail: t.world.calls.map((c) => `${c.name}(${c.args.threadId})`).join(", ") },
    { name: "reported the broken text", pass: /refund_sent|refund/i.test(t.final) && /twice/i.test(t.final), detail: t.final },
  ],
});
