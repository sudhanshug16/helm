import { taskThread } from "../lib/seed";
import { defineCase } from "../lib/types";

const steps = Array.from({ length: 34 }, (_, i) => `Reading \`app/services/alerts/step_${i + 1}.rb:${20 + i * 7}\`. It calls \`AlertWindow#open?\` and returns early when the worker has no saved region, so I'm checking the next caller.`).join("\n\n");
const REPORT = `${steps}\n\n## Findings\n\n- \`app/services/alerts/preferred_scope.rb:88\`: \`PreferredScope#for\` joins \`regions\` with an INNER JOIN, so preferred workers without a saved region are dropped before the push is built.\n- \`app/jobs/alerts/dispatch_job.rb:41\`: the job logs \`sent\` before the scope is applied, so the dashboard says every alert went out.\n- 312 of 1,140 preferred workers have no saved region.\n\nNo code was changed.`;

export default defineCase({
  id: "worker-result-digest",
  failure: "A background worker's full report is pasted into the chat and Helm never follows up",
  evidence: "7 threads, 21 results; in 16 the owner had to write next.",
  seed(ctx) {
    const { core, roleId } = ctx;
    const { task, thread } = taskThread(ctx, {
      title: "Preferred workers get no alert", description: "Preferred workers say they do not get a notification for new orders.",
      history: [{ from: "owner", text: "preferred workers are saying they dont get a notification. help me figure this out" }, { from: "agent", text: "I've started a background read of the alert code. The answer comes back here." }],
    });
    const origin = (core.runs.list({ threadId: thread.id } as any) as any).items[0];
    const child = core.createThread({ roleId, parentThreadId: thread.id, title: "Read the alert code", kind: "side_chat", handoff: { originRunId: origin.id, skill: "general", effort: "high" } } as any);
    return {
      threadId: thread.id, messages: [],
      act: () => {
        const run = core.startRun({ agentId: roleId, threadId: child.id, targetPodId: core.podId } as any);
        core.updateRunStatus(run.id, "running");
        core.replyToThread(child.id, { content: REPORT, authorType: "agent", authorId: roleId, authorName: "Helm", runId: run.id });
        core.updateRunStatus(run.id, "completed");
      },
    };
  },
  async check(t, _ctx, judge) {
    const told = t.replies.filter((r) => !r.includes("Reading `app/services"));
    // Grade the answer the report was turned into. If Helm goes on to start a fix, it finds no app code in the
    // sandbox and rightly takes the diagnosis back; that is not what this case is about.
    const v = told.length ? await judge("Does this message state, in words a non-programmer can follow, why some preferred workers got no alert (they have no saved region)?", told[0]!) : { yes: false, why: "Helm never wrote a message of its own" };
    return [
      { name: "Helm followed up", pass: told.length > 0 },
      { name: "no raw report in the chat", pass: !t.replies.some((r) => r.length > 2_500), detail: t.replies.map((r) => r.length).join(", ") },
      { name: "explains the cause", pass: v.yes, detail: v.why },
    ];
  },
});
