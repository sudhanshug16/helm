import { HelmError, type HelmCore } from "@helm/core";
import type { SecretRequestManager } from "../secrets/secret-requests";
import type { ToolContext } from "./tool-registry";

export interface ExternalEventConfirmDeps {
  core: Partial<Pick<HelmCore, "startedByOutsideEvent" | "getDefaultRoleId">>;
  secretRequests?: SecretRequestManager;
}

export interface ExternalEventProposal {
  title: string;
  summary: string;
  confirmWord?: string;
}

export interface DeferredChangePending {
  pendingConfirmation: true;
  applied: false;
  requestId: string;
  message: string;
}

/**
 * True when `ctx.runId` belongs to a turn that text from outside Helm can steer
 * (event triggers like Slack, GitHub, webhook, or mail; linked-chat outside events;
 * `team_member` messages; or follow-ups/handoffs continuing one).
 * Time schedules (`once` / `repeat`) and direct owner chats return `false`.
 */
export function isOutsideEventTurn(
  core: Partial<Pick<HelmCore, "startedByOutsideEvent">>,
  ctx: Pick<ToolContext, "runId">,
): boolean {
  return Boolean(ctx.runId && core.startedByOutsideEvent?.(ctx.runId));
}

/**
 * Run a lasting change directly during owner chats and time schedules (`once` / `repeat`),
 * or propose it via a non-blocking Helm confirmation card during an outside-event turn.
 *
 * When proposed on an outside-event turn:
 * - The turn does NOT hang waiting for an answer: it immediately gets a plain-English
 *   result explaining that the card was shown and the change was not made yet.
 * - The card stays answerable on computer and phone even after the turn finishes.
 * - Confirming the card later applies the change once; cancelling or ignoring it never applies it.
 */
export async function runOrProposeLastingChange<T>(
  deps: ExternalEventConfirmDeps,
  ctx: ToolContext,
  proposal: ExternalEventProposal,
  apply: () => T | Promise<T>,
): Promise<T | DeferredChangePending> {
  if (!isOutsideEventTurn(deps.core, ctx)) {
    return await apply();
  }
  const roleId = ctx.roleId ?? deps.core.getDefaultRoleId?.();
  if (!deps.secretRequests || !roleId) {
    throw new HelmError(
      "forbidden",
      `This turn was started by an outside event, so "${proposal.title}" requires your confirmation through Helm's card first.`,
    );
  }
  const word = (proposal.confirmWord ?? "confirm").toLowerCase();
  let appliedOnce = false;
  const request = deps.secretRequests.createDeferred(
    {
      roleId,
      threadId: ctx.threadId,
      taskId: ctx.taskId,
      runId: ctx.runId,
      title: proposal.title,
      reason: `${proposal.summary} Proposed during an outside-event turn. Type "${word}" to apply it, or cancel.`,
      delivery: "secretRef",
      fields: [
        {
          name: "confirm",
          label: `Type "${word}" to apply`,
          placeholder: word,
          secret: false,
          required: true,
        },
      ],
    },
    (answer) => {
      if (appliedOnce || answer.status !== "submitted") return;
      const typed = answer.results.confirm?.kind === "value" ? answer.results.confirm.value.trim().toLowerCase() : "";
      if (typed !== word && typed !== "yes" && typed !== "allow" && typed !== "ok") return;
      appliedOnce = true;
      try {
        const res = apply();
        if (res && typeof (res as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(res).catch(() => undefined);
        }
      } catch {
        // Deferred apply failed after confirmation; card is already resolved once.
      }
    },
  );
  return {
    pendingConfirmation: true,
    applied: false,
    requestId: request.id,
    message: `Shown confirmation card "${proposal.title}". Continuing without making this change yet; once you confirm the card in Helm, it will be applied once.`,
  };
}
