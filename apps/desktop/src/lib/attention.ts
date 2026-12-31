import { isTerminalRunStatus, type AgentRun, type SecretRequest, type Task, type Thread } from "@helm/protocol";
import { isListedChat, withoutTaskKey } from "./chat-list";

/** What a role / thread / task is waiting on from the owner: secure-input requests. */
export interface Waiting {
  secrets: number;
}

export const isWaiting = (waiting: Waiting) => waiting.secrets > 0;

/** "Needs input" / "N waiting" — the one label every list uses. */
export function waitingLabel(waiting: Waiting): string {
  return waiting.secrets > 1 ? `${waiting.secrets} waiting` : "Needs input";
}

type Pending = { secretRequests: readonly SecretRequest[] };

/** Pending items raised in this thread, or on the task the thread is linked to. */
export function threadWaiting({ secretRequests }: Pending, thread: Pick<Thread, "id" | "taskId">): Waiting {
  const matches = (item: { threadId?: Thread["id"]; taskId?: Task["id"] }) => item.threadId === thread.id || (!!thread.taskId && item.taskId === thread.taskId);
  return { secrets: secretRequests.filter((item) => item.status === "pending" && matches(item)).length };
}

/** Pending items for a task — linked directly, or raised in its task thread. */
export function taskWaiting({ secretRequests }: Pending, task: Pick<Task, "id" | "threadId">): Waiting {
  const matches = (item: { threadId?: Thread["id"]; taskId?: Task["id"] }) => item.taskId === task.id || (!!task.threadId && item.threadId === task.threadId);
  return { secrets: secretRequests.filter((item) => item.status === "pending" && matches(item)).length };
}

/**
 * The thread to open when Helm is waiting: the oldest pending item's thread (or its task's thread),
 * so the inline SecretRequestCard is the first thing you see. Undefined when nothing maps to a thread.
 */
export function waitingThreadFor({ secretRequests }: Pending, threads: readonly Thread[]): Thread | undefined {
  const pending = [...secretRequests]
    .filter((item) => item.status === "pending")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const item of pending) {
    const thread = threads.find((candidate) => candidate.id === item.threadId)
      ?? (item.taskId ? threads.find((candidate) => candidate.taskId === item.taskId && candidate.status !== "archived") : undefined);
    if (thread) return thread;
  }
  return undefined;
}

/**
 * Whether a child handoff/subagent thread is still active (running or waiting on owner input).
 * Only active handoffs stay pinned above the composer; completed/settled ones belong chronologically in chat history.
 */
export function isHandoffActive(
  thread: Pick<Thread, "id">,
  runs: readonly Pick<AgentRun, "threadId" | "status">[],
  secretRequests: readonly Pick<SecretRequest, "threadId" | "status">[],
): boolean {
  return runs.some((run) => run.threadId === thread.id && !isTerminalRunStatus(run.status))
    || secretRequests.some((req) => req.status === "pending" && req.threadId === thread.id);
}

/** A chat's name in the menu and in notifications. */
export const shortTitle = (thread: Thread, tasks: readonly Task[]) => withoutTaskKey(thread.title, thread, tasks.find((task) => task.id === thread.taskId)).title || "Chat";

/** One line in the menu bar item's menu. Without an `id` it is a question that belongs to no chat. */
export interface NewsItem { kind: "waiting" | "new"; id?: string; title: string }

const DAY = 86_400_000;
const mark = (text: string) => { let value = 2166136261; for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619); return (value >>> 0).toString(36); };

/** Something an agent waits for: a form to fill in, or a run that waits on another computer, whose form isn't here. */
export interface Question { id: string; chat?: Thread; title: string; /** It can only be answered on another computer. */ elsewhere?: true }
type Asked = Pending & { threads: readonly Thread[]; runs: readonly AgentRun[] };

/**
 * The chat a question shows in: the one it was asked in, the one that handed the work out, or the one of its task (its own
 * chat, else the oldest). The sidebar's mark follows the same rule (`Model.waitingChats` in the plugin).
 */
function askedIn({ threadId, taskId }: { threadId?: string; taskId?: string }, all: readonly Thread[]): Thread | undefined {
  // The sidebar knows no archived ones.
  const threads = all.filter((thread) => thread.status === "active");
  let chat = threads.find((thread) => thread.id === threadId);
  for (let up = 0; chat?.handoff && chat.parentThreadId && up < 10; up++) { const { parentThreadId } = chat; chat = threads.find((thread) => thread.id === parentThreadId); }
  if (chat && isListedChat(chat)) return chat;
  const own = (thread: Thread) => thread.kind === "task_thread" ? 0 : 1;
  return taskId ? threads.filter((thread) => thread.taskId === taskId && isListedChat(thread)).sort((a, b) => own(a) - own(b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0] : undefined;
}

/** Everything that waits for the person: the sidebar's mark, the menu, its number and the notifications come from this. */
export function questions({ threads, secretRequests, runs }: Asked, now = Date.now()): Question[] {
  const pending = secretRequests.filter((request) => request.status === "pending"), here = new Set(pending.map((request) => request.runId));
  return [
    ...pending.map((request) => ({ id: request.id, chat: askedIn(request, threads), title: request.title })),
    // On another computer. One that was switched off meanwhile never says that it is over, so an old one doesn't count.
    ...runs.flatMap((run) => {
      const chat = run.status === "waiting_input" && !here.has(run.id) && !(run.startedAt && now - Date.parse(run.startedAt) > DAY) ? askedIn(run, threads) : undefined;
      // It can ask more than once. Its summary has the question, so that is only marked, never kept.
      return chat ? [{ id: `run:${run.id}:${mark(run.summary ?? "")}`, chat, title: "", elsewhere: true as const }] : [];
    }),
  ];
}

/** What the number beside the menu bar item counts, each chat once: those that wait for the person, then those with something new, newest first. */
export function news(state: Asked & { tasks: readonly Task[] }): NewsItem[] {
  const { threads, tasks } = state, waiting = new Map<string, Thread>(), loose: NewsItem[] = [];
  for (const { chat, title } of questions(state)) {
    if (chat) waiting.set(chat.id, chat);
    else loose.push({ kind: "waiting", title });
  }
  const lines = (kind: NewsItem["kind"], chats: Thread[]): NewsItem[] =>
    chats.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id)).map((thread) => ({ kind, id: thread.id, title: shortTitle(thread, tasks) }));
  return [...lines("waiting", [...waiting.values()]), ...loose, ...lines("new", threads.filter((thread) => isListedChat(thread) && thread.unreadCount > 0 && !waiting.has(thread.id)))];
}
