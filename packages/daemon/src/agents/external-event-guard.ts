import { HelmError, type HelmCore } from "@helm/core";
import { canonicalJson, sha256Hex } from "@helm/protocol";
import type { SecretRequestManager } from "../secrets/secret-requests";
import type { ToolContext } from "./tool-registry";

export interface ExternalEventConfirmDeps {
  core: Partial<Pick<HelmCore, "startedByOutsideEvent" | "getDefaultRoleId">>;
  secretRequests?: SecretRequestManager;
}

export interface ExternalEventContentSnapshot {
  contentHash: string;
  title?: string;
  summary?: string;
}

export interface ExternalEventProposal {
  title: string;
  summary: string;
  confirmWord?: string;
  /** Explicit hash of the proposed content (defaults to hashing `{ title, summary }`). */
  contentHash?: string;
  /**
   * Re-read the target item at confirmation time to verify its content hash matches what the card showed.
   * If the hash changed, the change is NOT applied and a fresh confirmation card is opened instead.
   */
  describeCurrent?: () => ExternalEventContentSnapshot | null;
}

export interface DeferredChangePending {
  pendingConfirmation: true;
  applied: false;
  requestId: string;
  contentHash: string;
  message: string;
}

/** Stable SHA-256 hash of a canonical JSON payload for binding confirmation cards to exact content. */
export function hashCardContent(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/**
 * True when `ctx.runId` belongs to a turn that text from outside Helm can steer
 * (event triggers like Slack, GitHub, webhook, or mail; linked-chat outside events;
 * `team_member` messages; tainted tasks/messages/schedules; or follow-ups/handoffs continuing one).
 * Time schedules (`once` / `repeat`) created by the owner and direct owner chats return `false`.
 */
export function isOutsideEventTurn(
  core: Partial<Pick<HelmCore, "startedByOutsideEvent">>,
  ctx: Pick<ToolContext, "runId">,
): boolean {
  return Boolean(ctx.runId && core.startedByOutsideEvent?.(ctx.runId));
}

/**
 * Run a lasting change directly during owner chats and owner-created time schedules (`once` / `repeat`),
 * or propose it via a non-blocking Helm confirmation card during an outside-event turn.
 *
 * When proposed on an outside-event turn:
 * - The turn does NOT hang waiting for an answer: it immediately gets a plain-English
 *   result explaining that the card was shown and the change was not made yet.
 * - The card stores a `contentHash` of the exact proposed content and stays answerable
 *   on computer and phone even after the turn finishes.
 * - Confirming the card verifies the current content hash matches what was shown. If it
 *   changed in the meantime, nothing is applied and a fresh card is opened showing the new content.
 * - Otherwise, the change is applied once; cancelling or ignoring it never applies it.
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
  const secretRequests = deps.secretRequests;
  const word = (proposal.confirmWord ?? "confirm").toLowerCase();

  const openCard = (
    title: string,
    summary: string,
    contentHash: string,
    changedNotice = false,
  ): DeferredChangePending => {
    let appliedOnce = false;
    const reasonPrefix = changedNotice ? "This changed since the earlier card was shown. " : "";
    const request = secretRequests.createDeferred(
      {
        roleId,
        threadId: ctx.threadId,
        taskId: ctx.taskId,
        runId: ctx.runId,
        contentHash,
        title,
        reason: `${reasonPrefix}${summary} Proposed during an outside-event turn. Type "${word}" to apply it, or cancel.`,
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
        if (proposal.describeCurrent) {
          const latest = proposal.describeCurrent();
          if (!latest) return;
          if (latest.contentHash !== contentHash) {
            openCard(
              latest.title ?? title,
              latest.summary ?? summary,
              latest.contentHash,
              true,
            );
            return;
          }
        }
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
      contentHash,
      message: `Shown confirmation card "${title}". Continuing without making this change yet; once you confirm the card in Helm, it will be applied once.`,
    };
  };

  const initial = proposal.describeCurrent?.();
  const initialHash = initial?.contentHash ?? proposal.contentHash ?? hashCardContent({ title: proposal.title, summary: proposal.summary });
  return openCard(initial?.title ?? proposal.title, initial?.summary ?? proposal.summary, initialHash);
}
