import type { HelmCore } from "@helm/core";
import type { MessageId, MessageOrder, PodId, ThreadMessage, ToolCall } from "@helm/protocol";

export interface AgentMessageInput {
  content: string;
  authorId: string;
  authorName: string;
  runId?: string;
  toolCalls?: ToolCall[];
  order?: MessageOrder;
  /** The pod that did this, when another one stores it. */
  podId?: PodId;
  /** The message it takes its place right before. */
  before?: MessageId;
}

/**
 * Append an agent message with a pre-allocated id, so the `message.delta`
 * frames streamed under that id are finalized by the matching
 * `message.created` (the desktop store keys streaming bubbles by message id).
 */
export function postAgentMessage(
  core: HelmCore,
  threadId: string,
  id: MessageId,
  input: AgentMessageInput,
): ThreadMessage | undefined {
  const thread = core.getThread(threadId);
  if (!thread || thread.status === "archived") return undefined;
  return core.replyToThread(threadId, { ...input, id, authorType: "agent" });
}
