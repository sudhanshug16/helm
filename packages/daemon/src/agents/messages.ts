import type { HelmCore } from "@helm/core";
import { Attachment, type MessageId, type ThreadMessage, type ToolCall } from "@helm/protocol";
import type { EventHub } from "../stream/event-hub";

export interface AgentMessageInput {
  content: string;
  authorId: string;
  authorName: string;
  runId?: string;
  toolCalls?: ToolCall[];
}

/**
 * Append an agent message with a pre-allocated id, so the `message.delta`
 * frames streamed under that id are finalized by the matching
 * `message.created` (the desktop store keys streaming bubbles by message id).
 * Mirrors `ThreadRepository.reply` / `postToTaskThread`: same op-log tables,
 * unread bookkeeping, and episodic memory.
 */
export function postAgentMessage(
  core: HelmCore,
  hub: EventHub,
  threadId: string,
  id: MessageId,
  input: AgentMessageInput,
): ThreadMessage | undefined {
  const thread = core.getThread(threadId);
  if (!thread || thread.status === "archived") return undefined;
  const at = core.clock().toISOString();
  core.db.tx(() => {
    if (thread.kind === "task_thread" && thread.taskId) {
      core.oplog.commit("task_messages", id, "append", {
        id,
        task_id: thread.taskId,
        thread_id: thread.id,
        kind: "message",
        author_type: "agent",
        author_id: input.authorId,
        author_name: input.authorName,
        content: input.content,
        attachments_json: JSON.stringify([] as Attachment[]),
        run_id: input.runId ?? null,
        source_ref: null,
        created_at: at,
      });
      const t = core.db.get<{ unread_count: number }>("SELECT unread_count FROM tasks WHERE id = ?", thread.taskId);
      core.oplog.commit("tasks", thread.taskId, "patch", { unread_count: (t?.unread_count ?? 0) + 1 });
    } else {
      core.oplog.commit("thread_messages", id, "append", {
        id,
        thread_id: thread.id,
        author_type: "agent",
        author_id: input.authorId,
        author_name: input.authorName,
        content: input.content,
        attachments_json: "[]",
        tool_calls_json: JSON.stringify(input.toolCalls ?? []),
        run_id: input.runId ?? null,
        copied_from_message_id: null,
        created_at: at,
      });
    }
    const current = core.getThread(thread.id);
    core.oplog.commit("threads", thread.id, "patch", {
      updated_at: at > thread.updatedAt ? at : thread.updatedAt,
      unread_count: (current?.unreadCount ?? 0) + 1,
    });
  });
  const message = core.threads.getMessage(id);
  if (!message) return undefined;
  try {
    core.memory.recordEpisode({
      kind: "message",
      content: message.content,
      actor: input.authorName || input.authorId,
      roleId: thread.roleId,
      taskId: thread.taskId,
      threadId: thread.id,
      metadata: { messageId: message.id, authorType: "agent" },
      occurredAt: message.createdAt,
    });
  } catch {
    // episodic memory is best-effort
  }
  hub.publish({ type: "message.created", message });
  const updated = core.getThread(thread.id);
  if (updated) hub.publish({ type: "thread.updated", thread: updated });
  return message;
}
