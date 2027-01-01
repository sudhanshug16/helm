import type { HelmCore } from "@helm/core";
import {
  isListedChat,
  runNoticeText,
  threadNotices,
  waitingNoticeText,
  type HelmStreamEvent,
  type SecretRequest,
  type Task,
  type Thread,
  type ThreadNotices,
} from "@helm/protocol";

const GENERIC_TITLE = /^(?:(?:Point & )?Ask · .*|Main|)$/i;

function taskFor(core: HelmCore, thread: Thread): Pick<Task, "id" | "key" | "title" | "threadId"> | undefined {
  if (!thread.taskId) return undefined;
  try {
    return core.getTask(thread.taskId).task;
  } catch {
    return undefined;
  }
}

function firstOwnerMessageFor(core: HelmCore, thread: Thread): string | undefined {
  if (thread.handoff || thread.kind === "task_thread" || !GENERIC_TITLE.test(thread.title)) return undefined;
  const row = core.db.get<{ content: string }>(
    "SELECT content FROM thread_messages WHERE thread_id = ? AND author_type = 'owner' ORDER BY created_at ASC, id ASC LIMIT 1",
    thread.id,
  );
  return row?.content;
}

/** Finished display & notification copy for one thread (via `chatPreview` / `threadNotices`). */
export function buildThreadNotices(core: HelmCore, thread: Thread): ThreadNotices {
  const task = taskFor(core, thread);
  const firstOwnerMessage = firstOwnerMessageFor(core, thread);
  return threadNotices({
    thread,
    ...(task && { task }),
    ...(firstOwnerMessage && { firstOwnerMessage }),
  });
}

/** Resolve which listed chat holds a secret request (matches `waitingChatIds` in `chat-view.ts`). */
function threadForSecretRequest(core: HelmCore, req: Pick<SecretRequest, "threadId" | "taskId">): Thread | undefined {
  let chat = req.threadId ? core.getThread(req.threadId) : undefined;
  if (chat && chat.status !== "active") chat = undefined;
  for (let up = 0; chat?.handoff && chat.parentThreadId && up < 10; up++) {
    const parent = core.getThread(chat.parentThreadId);
    chat = parent && parent.status === "active" ? parent : undefined;
  }
  if (chat && isListedChat(chat)) return chat;
  if (!req.taskId) return undefined;
  const candidates = core.listThreads({ taskId: req.taskId, status: "active", limit: 200 }).items.filter(isListedChat);
  candidates.sort((a, b) => {
    const own = (t: Thread) => (t.kind === "task_thread" ? 0 : 1);
    return own(a) - own(b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  });
  return candidates[0];
}

/** Finished privacy-safe notification text for a `secret_request.created` event (never names the secret). */
export function waitingNoticeForRequest(core: HelmCore, req: Pick<SecretRequest, "threadId" | "taskId">): string {
  const chat = threadForSecretRequest(core, req);
  if (!chat) return waitingNoticeText();
  const task = taskFor(core, chat);
  const firstOwnerMessage = firstOwnerMessageFor(core, chat);
  return waitingNoticeText({
    thread: chat,
    ...(task && { task }),
    ...(firstOwnerMessage && { firstOwnerMessage }),
  });
}

/** Attach finished display & notification copy from `chat-view.ts` to outgoing daemon stream events. */
export function enrichStreamEvent(core: HelmCore, event: HelmStreamEvent): HelmStreamEvent {
  if (event.type === "thread.created" || event.type === "thread.updated") {
    return {
      ...event,
      thread: {
        ...event.thread,
        notices: buildThreadNotices(core, event.thread),
      },
    };
  }
  if (event.type === "run.finished") {
    const thread = core.getThread(event.run.threadId);
    const task = thread ? taskFor(core, thread) : undefined;
    const firstOwnerMessage = thread ? firstOwnerMessageFor(core, thread) : undefined;
    const noticeText = runNoticeText({
      run: event.run,
      ...(thread && { thread }),
      ...(task && { task }),
      ...(firstOwnerMessage && { firstOwnerMessage }),
    });
    return noticeText ? { ...event, noticeText } : event;
  }
  return event;
}
