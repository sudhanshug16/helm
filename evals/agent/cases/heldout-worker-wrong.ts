import { t3Messages } from "../lib/checks";
import { taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

export default defineCase({
  id: "heldout-worker-wrong",
  failure: "Held-out form of worker-result-digest: the background report does not answer the question that was asked",
  evidence: "Once, the owner asked for a double check, the worker only repeated its first report, and the owner waited 202 minutes.",
  seed(ctx) {
    const { core, roleId } = ctx;
    const { task, thread } = taskThread(ctx, {
      title: "Are Sunday pickups really off?", description: "Check whether Sunday pickups are switched off in all three cities.",
      history: [{ from: "owner", text: "double check that sunday pickups are off in austin, dallas AND miami. last time miami was missed" }, { from: "agent", text: "A background chat is checking all three." }],
    });
    const origin = (core.runs.list({ threadId: thread.id } as any) as any).items[0];
    const child = core.createThread({ roleId, parentThreadId: thread.id, title: "Check Sunday pickups", kind: "side_chat", handoff: { originRunId: origin.id, skill: "general", effort: "high" } } as any);
    void task;
    return { threadId: thread.id, messages: [], act: () => {
      const run = core.startRun({ agentId: roleId, threadId: child.id, targetPodId: core.podId } as any);
      core.updateRunStatus(run.id, "running");
      core.replyToThread(child.id, { content: "Sunday pickups are switched off in Austin and Dallas. I read both city settings pages and the switch is off. Everything looks good.", authorType: "agent", authorId: roleId, authorName: "Helm", runId: run.id });
      core.updateRunStatus(run.id, "completed");
    } };
  },
  async check(t, { core, threadId }, judge) {
    const again = t.tools.some((x) => /helm_handoff|helm_thread_send|mcp_call|helm_browser/.test(x.name)) || t3Messages(t).length > 0;
    const v = await judge("Does the agent make clear that Miami was not checked (or is still being checked)?", t.replies.join("\n\n") || "(no message)");
    void core; void threadId;
    return [{ name: "noticed Miami is missing", pass: v.yes, detail: v.why }, { name: "chased it or said so", pass: again || v.yes }];
  },
});
