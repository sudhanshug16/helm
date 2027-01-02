import { HelmError, type HelmCore } from "@helm/core";
import type { SecretRequestManager } from "../secrets/secret-requests";
import type { ToolContext } from "./tool-registry";

export interface ExternalEventConfirmDeps {
  core: Partial<Pick<HelmCore, "startedByTrigger" | "runs" | "getDefaultRoleId">>;
  secretRequests?: SecretRequestManager;
}

export interface ExternalEventProposal {
  title: string;
  summary: string;
  confirmWord?: string;
}

/** True when `ctx.runId` belongs to a turn started by a schedule, reminder, or external event. */
export function isExternalTriggerTurn(
  core: Partial<Pick<HelmCore, "startedByTrigger">>,
  ctx: Pick<ToolContext, "runId">,
): boolean {
  return Boolean(ctx.runId && core.startedByTrigger?.(ctx.runId));
}

/**
 * Gate any lasting change proposed during a trigger/external-event turn behind Helm's
 * confirmation card (`SecretRequestManager`).
 *
 * - Direct owner chat turns pass straight through.
 * - External-event turns must have an active running turn and explicit owner confirmation
 *   through Helm's card; otherwise throws `HelmError("forbidden", ...)` without changing anything.
 */
export async function confirmLastingChangeIfExternalEvent(
  deps: ExternalEventConfirmDeps,
  ctx: ToolContext,
  proposal: ExternalEventProposal,
): Promise<void> {
  if (!isExternalTriggerTurn(deps.core, ctx)) return;
  const activeRun = ctx.runId ? deps.core.runs?.get(ctx.runId) : undefined;
  const roleId = ctx.roleId ?? deps.core.getDefaultRoleId?.();
  if (!deps.secretRequests || !roleId || !activeRun || activeRun.status !== "running") {
    throw new HelmError(
      "forbidden",
      `This turn was started by an outside event, so "${proposal.title}" requires your confirmation through Helm's card first.`,
    );
  }
  const word = (proposal.confirmWord ?? "confirm").toLowerCase();
  const answer = await deps.secretRequests.createAndWait(
    {
      roleId,
      threadId: ctx.threadId,
      taskId: ctx.taskId,
      runId: ctx.runId,
      title: proposal.title,
      reason: `${proposal.summary} Proposed during an automated event turn. Type "${word}" to allow it, or cancel.`,
      delivery: "secretRef",
      fields: [
        {
          name: "confirm",
          label: `Type "${word}" to confirm`,
          placeholder: word,
          secret: false,
          required: true,
        },
      ],
    },
    ctx.signal,
  );
  if (answer.status !== "submitted") {
    throw new HelmError(
      "forbidden",
      answer.reason || `Cancelled "${proposal.title}". Nothing was changed.`,
    );
  }
  const typed = answer.results.confirm?.kind === "value" ? answer.results.confirm.value.trim().toLowerCase() : "";
  if (typed !== word && typed !== "yes" && typed !== "allow" && typed !== "ok") {
    throw new HelmError("forbidden", `Cancelled "${proposal.title}". Nothing was changed.`);
  }
}
