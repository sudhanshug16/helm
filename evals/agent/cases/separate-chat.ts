import { t3Mcp } from "../lib/mocks";
import { only, taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "separate-chat",
  failure: "Asked to take work to a separate thread, Helm starts a background worker that keeps reporting back into the same chat",
  evidence: "T-549 on 2026-12-26: one report in the old chat within 90 seconds. T-543's worker reported back 11 times.",
  mcp: [t3Mcp({ threads: [] })],
  seed(ctx) {
    const { thread } = taskThread(ctx, {
      title: "Recurring pickups", description: "Let customers own their pickup schedule.",
      history: [{ from: "owner", text: "can customers pick the 1st monday of the month?" }, { from: "agent", text: "Not yet, only a calendar date from 1 to 28. I can log \"1st Monday / 2nd Tuesday\" as a separate small feature if you want it." }],
    });
    return only(thread.id, "yes let's start working on that in a separate thread, for 1 pickup a month plans");
  },
  check(t) {
    const made = t.tools.filter((x) => x.name === "helm_thread_create" && x.input?.brief);
    const link = JSON.stringify(made[0]?.output ?? "").match(/helm:\/\/chat\/thread\/\w+/)?.[0];
    return [
      { name: "no background worker", pass: !t.tools.some((x) => x.name === "helm_handoff"), detail: t.tools.map((x) => x.name).join(", ") },
      { name: "started one separate chat with a brief", pass: made.length === 1, detail: made.map((x) => x.input.brief).join("\n---\n") },
      { name: "links to it", pass: !!link && t.replies.some((r) => r.includes(link)), detail: t.final },
    ];
  },
});
