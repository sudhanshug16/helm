// What Helm knows and which chats belong in the sidebar. No Ardia imports, so it runs under plain tests.

export type Thread = {
  id: string; title: string; kind: string; status: string; unreadCount: number; updatedAt: string; createdAt: string;
  taskId?: string; firstQuestion?: string; handoff?: unknown;
};
export type Run = { id: string; threadId?: string; status: string };
export type Ask = { id: string; threadId?: string; taskId?: string; status: string };
export type Task = { id: string; key: string; title: string; threadId?: string };
export type Mark = "waiting" | "running" | "unread" | null;
/** A chat whose tab the person closed: it stays away until something new happens in it. */
export type Closed = { at: string; waiting: boolean };

const DONE = new Set(["completed", "failed", "cancelled"]);
const RECENT = 4;

export class Model {
  threads = new Map<string, Thread>();
  runs = new Map<string, Run>();
  asks = new Map<string, Ask>();
  tasks = new Map<string, Task>();

  load(threads: Thread[], runs: Run[], asks: Ask[], tasks: Task[]) {
    this.threads = new Map(threads.map((item) => [item.id, item]));
    this.runs = new Map(runs.filter((item) => !DONE.has(item.status)).map((item) => [item.id, item]));
    this.asks = new Map(asks.filter((item) => item.status === "pending").map((item) => [item.id, item]));
    this.tasks = new Map(tasks.map((item) => [item.id, item]));
  }

  /** Apply one helmd event. False when it changes nothing the sidebar shows. */
  apply(event: any): boolean {
    if (event.thread?.id && /^thread\./.test(event.type)) this.threads.set(event.thread.id, event.thread);
    else if (event.run?.id && /^run\./.test(event.type)) {
      if (DONE.has(event.run.status)) this.runs.delete(event.run.id);
      else this.runs.set(event.run.id, event.run);
    } else if (event.request?.id && /^secret_request\./.test(event.type)) {
      if (event.request.status === "pending") this.asks.set(event.request.id, event.request);
      else this.asks.delete(event.request.id);
    } else if (event.task?.id && /^task\./.test(event.type)) this.tasks.set(event.task.id, event.task);
    else return false;
    return true;
  }

  listed(thread: Thread): boolean {
    return thread.status === "active" && !thread.handoff && thread.kind !== "system_internal";
  }

  /** Helm's `chatLabel` (apps/desktop/src/lib/chat-list.ts). */
  title(thread: Thread): string {
    const task = thread.taskId ? this.tasks.get(thread.taskId) : undefined;
    const source = /^(?:Point & )?Ask · (.+)$/i.exec(thread.title)?.[1];
    const generic = !!source || !thread.title || thread.title === "Main";
    if (task?.title && (thread.kind === "task_thread" || task.threadId === thread.id || generic || thread.title === "New chat")) {
      return `${task.key}: ${task.title}`;
    }
    return (generic && thread.firstQuestion) || source || thread.title || "Untitled chat";
  }

  waiting(thread: Thread): boolean {
    for (const ask of this.asks.values()) {
      if (ask.threadId === thread.id || (ask.taskId && ask.taskId === thread.taskId)) return true;
    }
    return false;
  }

  running(thread: Thread): boolean {
    for (const run of this.runs.values()) if (run.threadId === thread.id) return true;
    return false;
  }

  /** The one mark a row shows: what needs the person wins. */
  mark(id: string): Mark {
    const thread = this.threads.get(id);
    if (!thread) return null;
    return this.waiting(thread) ? "waiting" : this.running(thread) ? "running" : thread.unreadCount > 0 ? "unread" : null;
  }

  /**
   * Chats that should get a tab now, newest last. `open` already have one. The first time, the few most
   * recent chats come along; later only a chat that is running, waiting or unread brings itself back.
   */
  missing(open: Set<string>, closed: Record<string, Closed>, first: boolean): Thread[] {
    const newest = [...this.threads.values()].filter((thread) => this.listed(thread))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    const recent = new Set(first ? newest.filter((thread) => thread.kind !== "role_main").slice(0, RECENT).map((thread) => thread.id) : []);
    return newest.filter((thread) => {
      if (open.has(thread.id)) return false;
      const was = closed[thread.id];
      const waiting = this.waiting(thread);
      if (was) return (thread.unreadCount > 0 && thread.updatedAt > was.at) || (waiting && !was.waiting);
      return waiting || this.running(thread) || thread.unreadCount > 0 || recent.has(thread.id);
    }).reverse();
  }

  /** Tabs of chats that were archived, in Helm or on another device. */
  gone(open: Set<string>): string[] {
    return [...open].filter((id) => this.threads.get(id)?.status === "archived");
  }
}

const CHAT = "app/?popout=section:agents&bare=1";
export const chatUrl = (base: string, id: string) => `${base}/${CHAT}#thread=${id}`;
export const newChatUrl = (base: string) => `${base}/${CHAT}#new`;
export const askUrl = (base: string, key: string) => `${newChatUrl(base)}&key=${key}&ask={query}`;
export const boardUrl = (base: string) => `${base}/app/?popout=section:board&bare=1`;
export const settingsUrl = (base: string) => `${base}/app/?popout=section:settings&bare=1`;
/** The chat a tab shows, "new" for a chat not started yet, or undefined for any other page. */
export function chatOf(base: string, url: string): string | undefined {
  if (!url.startsWith(`${base}/app/?`)) return undefined;
  if (url.endsWith("#new")) return "new";
  return /#thread=([\w-]+)$/.exec(url)?.[1];
}
