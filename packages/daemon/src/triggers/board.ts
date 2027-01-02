import { randomUUID } from "node:crypto";
import { sourceId, type HelmCore } from "@helm/core";
import type { DaemonSystemMethods, DaemonSystemOutput } from "@helm/protocol";
import type { z } from "zod";

/** Start a task from Work in its own chat. Sending the same `requestId` again answers with the first run. */
export function dispatchTask(
  core: HelmCore, { taskId, body, requestId = randomUUID(), from, runOn }: z.output<(typeof DaemonSystemMethods)["board.dispatch"]["input"]>,
): DaemonSystemOutput<"board.dispatch"> {
  const { task } = core.getTask({ id: taskId });
  const id = sourceId("message", `board:${taskId}:${requestId}`);
  let threadId = core.threads.getMessage(id)?.threadId;
  if (!threadId) {
    threadId = core.ensureTaskDispatchThread(taskId).id;
    if (runOn !== undefined) core.setThreadPod(threadId, runOn?.podId ?? null, runOn?.only);
    // An archived task goes back to the backlog first.
    if (task.status === "archived") core.moveTaskStatus(taskId, "backlog", "system");
    core.updateTask(taskId, { status: "working", ownerRoleId: core.getDefaultRoleId() }, "system");
  }
  const { runId } = core.sendToThread(threadId, {
    id, authorType: "owner", authorId: "owner", authorName: "Owner", delivery: "followup", fromPhone: from === "phone",
    ...(task.fromOutside ? { fromOutside: true } : {}),
    content: `[work ${(task.projectId && core.getProject(task.projectId)?.slug) || "global"}] ${body || task.description || task.title}`.trim(),
  });
  return { task: core.getTask({ id: taskId }).task, threadId, runId };
}
