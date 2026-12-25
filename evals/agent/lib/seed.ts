import type { SeedContext, Seeded } from "./types";

export const REPO = "acme/app";
export const PROJECT = "proj-app";

type Said = { from: "owner" | "agent" | "t3"; text: string };

/** Post a past message. Agent messages carry a finished run, as real history does. */
export function say({ core, roleId }: SeedContext, threadId: string, m: Said, taskId?: string) {
  if (m.from === "agent") {
    const run = core.startRun({ agentId: roleId, threadId, taskId, targetPodId: core.podId } as any);
    core.updateRunStatus(run.id, "running"); // claimed before the runtime can pick it up
    core.replyToThread(threadId, { content: m.text, authorType: "agent", authorId: roleId, authorName: "Helm", runId: run.id });
    core.updateRunStatus(run.id, "completed");
  } else core.replyToThread(threadId, m.from === "owner" ? { content: m.text, authorType: "owner", authorId: "owner", authorName: "Owner" } : { content: m.text, authorType: "system", authorId: "t3-mcp-watcher", authorName: "T3 Code" });
}

/** A task thread with earlier conversation in it. */
export function taskThread(ctx: SeedContext, t: { title: string; description?: string; status?: string; pr?: number; history?: Said[] }) {
  const { core, roleId } = ctx;
  const task = core.createTask({ title: t.title, description: t.description ?? t.title, status: "working" } as any);
  if (t.pr) core.updateTask(task.id, { pr: { repo: REPO, number: t.pr, url: `https://github.com/${REPO}/pull/${t.pr}`, ciStatus: "none", codexClean: false, hasUxChanges: false, screenshotsAttached: false, deployStatus: "none" } } as any);
  if (t.status && t.status !== "working") core.moveTaskStatus(task.id, t.status as any);
  const thread = core.createThread({ roleId, taskId: task.id, kind: "task_thread", title: t.title } as any);
  for (const m of t.history ?? []) say(ctx, thread.id, m, task.id);
  return { task, thread };
}

/** T3 Code reports a finished run and wakes Helm, exactly as `T3McpWatcher` does. */
export function t3Settled({ core }: SeedContext, threadId: string, t3: { id: string; title: string }, reply: string) {
  core.sendToThread(threadId, {
    authorType: "system", authorId: "t3-mcp-watcher", authorName: "T3 Code", delivery: "followup", wake: true,
    content: `T3 Code thread [${t3.title}](t3-thread://v2/11111111-2222-4333-8444-555555555555/${t3.id}) (t3code) settled: **completed**.\n\nLatest reply:\n\n${reply}`,
  });
}

export const only = (threadId: string, ...messages: string[]): Seeded => ({ threadId, messages });

/** A Slack message reaches Helm's main chat through the real event bus and routing rules. */
export async function slackEvent({ daemon, core }: SeedContext, from: string, text: string, channel = "C0OPS") {
  const bus = daemon.bus as any;
  const ts = `${1798170000 + Math.floor(performance.now())}.000100`;
  const connector = bus.ensureConnector("slack", "Slack");
  const r = bus.ingest(
    { source: "slack", connectorId: connector.id, dedupeKey: `${channel}:${ts}`, actorId: `U${from.toUpperCase()}`, actorName: from, isOwner: false, channelOrRepo: channel, summary: text, payload: { channel, ts, threadTs: ts, text } },
    { body: `${text}\n\n(Slack ${channel}, thread_ts ${ts}; reply with slack_post_message)` },
  );
  while (core.listActiveRuns().length) await Bun.sleep(150);
  return r;
}
export const mainThread = ({ core, roleId }: SeedContext) => core.ensureRoleMainThread(roleId as any).id;
