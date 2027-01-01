// What Helm knows and which chats belong in the sidebar. No Ardia imports, so it runs under plain tests.

export type Thread = {
  id: string; title: string; kind: string; status: string; unreadCount: number; updatedAt: string; createdAt: string;
  taskId?: string; firstQuestion?: string; handoff?: unknown; parentThreadId?: string;
};
export type Run = { id: string; threadId?: string; taskId?: string; status: string; startedAt?: string };
export type Ask = { id: string; threadId?: string; taskId?: string; runId?: string; status: string };
export type Task = { id: string; key: string; title: string; status?: string; threadId?: string };
export type Mark = "waiting" | "running" | "unread" | null;
/** A chat whose tab the person closed: it stays away until something new happens in it. */
export type Closed = { at: string; waiting: boolean };

const DONE = new Set(["completed", "failed", "cancelled", "skipped"]);
const LANDED = new Set(["shipped", "archived"]);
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
    } else if (event.task?.id && /^task\./.test(event.type)) {
      // Helm's pages know no finished ones either, and both have to call a chat the same.
      if (LANDED.has(event.task.status)) this.tasks.delete(event.task.id);
      else this.tasks.set(event.task.id, event.task);
    } else return false;
    return true;
  }

  listed(thread: Thread): boolean {
    return thread.status === "active" && !thread.handoff && thread.kind !== "system_internal";
  }

  /** The name of a chat's tab: `label` without the task key Helm put before it. Helm's `withoutTaskKey`. */
  title(thread: Thread): string {
    const label = this.label(thread), [, lead = "", key, rest = ""] = /^((?:Branch · )*)(T-[1-9]\d*): (.+)$/s.exec(label) ?? [];
    if (!key || !thread.taskId) return label;
    const task = this.tasks.get(thread.taskId), branch = !!lead || rest.endsWith(" (branch)");
    return !task || (key === task.key && (rest === task.title || branch)) ? lead + rest : label;
  }

  /** Helm's `chatLabel` (apps/desktop/src/lib/chat-list.ts). The chat's icon goes by it too. */
  label(thread: Thread): string {
    const task = thread.taskId ? this.tasks.get(thread.taskId) : undefined;
    const source = /^(?:Point & )?Ask · (.+)$/i.exec(thread.title)?.[1];
    const generic = !!source || !thread.title || thread.title === "Main";
    if (task?.title && (thread.kind === "task_thread" || task.threadId === thread.id || generic || thread.title === "New chat")) {
      return `${task.key}: ${task.title}`;
    }
    return (generic && thread.firstQuestion) || source || thread.title || "Untitled chat";
  }

  /** The chats that wait for the person: Helm's `questions` (apps/desktop/src/lib/attention.ts), so menu, number and marks agree. */
  waitingChats(): Set<string> {
    const asks = [...this.asks.values()], here = new Set(asks.map((ask) => ask.runId)), chats = new Set<string>();
    for (const { threadId, taskId } of [...asks, ...[...this.runs.values()].filter((run) => run.status === "waiting_input" && !here.has(run.id) && !(run.startedAt && Date.now() - Date.parse(run.startedAt) > 86_400_000))]) {
      let chat = threadId ? this.threads.get(threadId) : undefined;
      // A tab can show the work a chat handed out. It has a mark too.
      for (let up = 0; chat?.handoff && chat.parentThreadId && up < 10; up++) { chats.add(chat.id); chat = this.threads.get(chat.parentThreadId); }
      if ((!chat || !this.listed(chat)) && taskId) {
        const own = (thread: Thread) => thread.kind === "task_thread" ? 0 : 1;
        chat = [...this.threads.values()].filter((thread) => thread.taskId === taskId && this.listed(thread)).sort((a, b) => own(a) - own(b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
      }
      if (chat && this.listed(chat)) chats.add(chat.id);
    }
    return chats;
  }
  waiting(thread: Thread): boolean { return this.waitingChats().has(thread.id); }

  /** What Work counts as "Waiting": tasks on it with something to answer (`selectWaitingTaskIds` in Helm). */
  waitingTasks(): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (LANDED.has(task.status ?? "")) continue;
      for (const ask of this.asks.values()) {
        if (ask.taskId === task.id || (task.threadId && ask.threadId === task.threadId)) { count++; break; }
      }
    }
    return count;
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
    // A tab that shows a hand-off is still the tab of the chat it belongs to.
    open = new Set(open);
    for (const id of open) { const inner = this.threads.get(id); if (inner?.handoff && inner.parentThreadId) open.add(inner.parentThreadId); }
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
/**
 * `again=1`: load the page anew. Behind a New Tab the tab may still be on another page of Helm's. When only what follows the
 * `#` differs, Ardia shows that one again and goes nowhere. The page takes the mark out again.
 */
export const anew = (url: string) => url.includes("#") ? url.replace("#", "&again=1#") : url;
export const askUrl = (base: string, key: string) => `${anew(newChatUrl(base))}&key=${key}&ask={query}`;
export const boardUrl = (base: string) => `${base}/app/?popout=section:board&bare=1`;
export const settingsUrl = (base: string) => `${base}/app/?popout=section:settings&bare=1`;
export const historyUrl = (base: string) => `${base}/${CHAT}#history`;
export const appsUrl = (base: string) => `${base}/app/?popout=section:apps&bare=1`;
export const clipsUrl = (base: string) => `${base}/app/?popout=section:clips&bare=1`;
/** The chat a tab shows, "new" for a chat not started yet, or undefined for any other page. */
export function chatOf(base: string, url: string): string | undefined {
  if (!url.startsWith(`${base}/app/?`)) return undefined;
  if (url.endsWith("#new")) return "new";
  return /#thread=([\w-]+)(?:&message=[\w-]+)?$/.exec(url)?.[1];
}

/** Helm's pages by section, with what may follow the `#`. The same addresses as Helm's `src/lib/places-url.ts`. */
const PAGES: Record<string, RegExp> = {
  agents: /^(?:new|history|thread=[\w-]{1,128}(?:&message=[\w-]{1,128})?)$/,
  board: /^(?:task=[\w-]{1,128})?$/,
  apps: /^(?:(?:automations|scripted|schedules)(?:=[\w.-]{1,128})?|app=[\w-]{1,128}(?:&page=[\w-]{1,128})?)?$/,
  clips: /^(?:clip=[\w-]{1,128})?$/,
  memory: /^(?:matter=[\w-]{1,128})?$/,
  settings: /^(?:tab=[a-z]{1,32}(?:&join=[\w.%~-]{1,1024})?)?$/,
};
export type PageKind = "chat" | "new" | "chats" | "board" | "apps" | "automations" | "clips" | "memory" | "settings";
export type Page = { kind: PageKind; hash: string };

/** The place of Helm an address shows. Undefined for anything that isn't exactly one of Helm's own pages. */
export function pageOf(base: string, url: string): Page | undefined {
  const start = `${base}/app/?popout=section:`;
  if (!base || !url.startsWith(start)) return undefined;
  const [, section, hash = ""] = /^([a-z]+)&bare=1(?:#(.*))?$/.exec(url.slice(start.length)) ?? [];
  if (!section || !Object.hasOwn(PAGES, section) || !PAGES[section]!.test(hash)) return undefined;
  const kind = section === "agents" ? hash === "new" ? "new" : hash === "history" ? "chats" : "chat"
    : section === "apps" && /^(automations|scripted|schedules)/.test(hash) ? "automations" : section as PageKind;
  return { kind, hash };
}

/**
 * Which open tab shows `url`: `go` when it only has to come to the front, else it takes the address too. An App keeps
 * its tab while it is open there, and another App gets one of its own.
 */
export function tabFor<T extends { url: string }>(base: string, url: string, tabs: T[]): { tab: T; go: boolean } | undefined {
  const want = pageOf(base, url);
  if (!want) return undefined;
  const there = tabs.flatMap((tab) => { const page = pageOf(base, tab.url); return page?.kind === want.kind ? [{ tab, page }] : []; });
  const exact = there.find(({ page }) => page.hash === want.hash);
  if (exact) return { tab: exact.tab, go: true };
  if (want.kind === "chat") {
    const same = tabs.find((tab) => chatOf(base, tab.url) === chatOf(base, url));
    return same && { tab: same, go: !/&message=/.test(want.hash) };
  }
  // Without an item it is the place itself, whatever its tab shows now.
  const plain = !want.hash;
  const other = want.kind === "apps" && !plain ? there.find(({ page }) => !page.hash) : there[0];
  return other && { tab: other.tab, go: plain };
}

const MAC: Record<string, string> = { commandorcontrol: "⌘", cmdorctrl: "⌘", command: "⌘", cmd: "⌘", meta: "⌘", super: "⌘", control: "⌃", ctrl: "⌃", alt: "⌥", option: "⌥", shift: "⇧" };
const OTHER: Record<string, string> = { commandorcontrol: "Ctrl", cmdorctrl: "Ctrl", control: "Ctrl", ctrl: "Ctrl", alt: "Alt", option: "Alt", shift: "Shift", command: "Super", cmd: "Super", meta: "Super", super: "Super" };
/** An Electron accelerator as people write it: "⌘J" on a Mac, "Ctrl+J" elsewhere. */
export function keysText(accelerator: string, mac: boolean): string {
  const names = mac ? MAC : OTHER;
  const parts = accelerator.split("+").filter(Boolean).map((part) => names[part.toLowerCase()] ?? (part.length === 1 ? part.toUpperCase() : part));
  // Apple's order of the signs.
  if (mac) parts.sort((a, b) => ("⌃⌥⇧⌘".indexOf(a) + 1 || 9) - ("⌃⌥⇧⌘".indexOf(b) + 1 || 9));
  return parts.join(mac ? "" : "+");
}
