import { expect, test } from "bun:test";
import type { SecretRequest, Task, Thread } from "@helm/protocol";
import { chatIcon } from "../../../ardia-plugin/src/icons";
import { Model } from "../../../ardia-plugin/src/model";
import { news } from "../attention";
import { preferredChatIcon } from "../chat-icons";
import { chatLabel, withoutTaskKey } from "../chat-list";
import { searchSections } from "../search-list";
import { helmItems, searchHelmd } from "../search-source";

const AT = "2026-01-10T12:00:00.000Z";
const task = (more: object = {}) => ({ id: "t1", key: "T-554", title: "QR self-serve for shops", status: "working", labels: [], updatedAt: AT, ...more }) as unknown as Task;
const thread = (title: string, more: object = {}) => ({ id: "c1", title, kind: "side_chat", status: "active", unreadCount: 0, createdAt: AT, updatedAt: AT, ...more }) as unknown as Thread;

/** What each case is called in a tab: by Helm's page once it is loaded, and by the plugin while it sleeps. */
const CASES: [what: string, thread: Thread, task: Task | undefined, name: string][] = [
  ["a task's own chat", thread("T-554: QR self-serve for shops", { kind: "task_thread", taskId: "t1" }), task(), "QR self-serve for shops"],
  ["a chat that became the task's", thread("T-554: QR self-serve for shops", { taskId: "t1" }), task({ threadId: "c1" }), "QR self-serve for shops"],
  ["a task that is finished and not loaded", thread("T-554: QR self-serve for shops", { taskId: "t1" }), undefined, "QR self-serve for shops"],
  ["a task renamed a moment ago", thread("T-554: Old name", { kind: "task_thread", taskId: "t1" }), task(), "QR self-serve for shops"],
  ["a branch, also after the task got another name", thread("T-554: Old name (branch)", { taskId: "t1" }), task(), "Old name (branch)"],
  ["a branch made in the chat", thread("Branch · T-554: Old name", { taskId: "t1" }), task(), "Branch · Old name"],
  ["words someone typed, in a chat of no task", thread("T-554: please look at this"), undefined, "T-554: please look at this"],
  ["words someone typed, in a second chat of the task", thread("T-554: please look at this", { taskId: "t1" }), task({ threadId: "other" }), "T-554: please look at this"],
  ["another task's key", thread("T-9: QR self-serve for shops", { taskId: "t1" }), task({ threadId: "other" }), "T-9: QR self-serve for shops"],
  ["something like a key", thread("T-shirts: which ones", { taskId: "t1" }), task({ threadId: "other" }), "T-shirts: which ones"],
  ["a chat without a name, with a task", thread("New chat", { taskId: "t1" }), task({ threadId: "other" }), "QR self-serve for shops"],
];

test("a tab has the chat's name without the key Helm put before it, the same asleep and loaded", () => {
  for (const [what, chat, own, name] of CASES) {
    const model = new Model(); model.load([chat] as never, [], [], own ? [own] as never : []);
    expect([what, withoutTaskKey(chatLabel(chat, undefined, own).title, chat, own).title, model.title(chat as never)]).toEqual([what, name, name]);
  }
});

test("once the task is finished, the sleeping tab and the page still agree on the name", () => {
  const chat = thread("T-554: please look at this", { taskId: "t1" }), model = new Model();
  model.load([chat] as never, [], [], [task({ threadId: "other" })] as never); expect(model.title(chat as never)).toBe("T-554: please look at this");
  model.apply({ type: "task.updated", task: task({ threadId: "other", status: "shipped" }) });
  expect(model.title(chat as never)).toBe(withoutTaskKey(chat.title, chat, undefined).title);
});

test("the icon doesn't change with the key gone", () => {
  for (const title of ["T-554: QR self-serve for shops", "T-1: Fix the login bug", "T-20: Quarterly budget", "T-7: zzz"]) for (const id of ["a", "b", "thr_01"]) {
    const short = title.replace(/^T-\d+: /, "");
    expect(preferredChatIcon(id, short)).toBe(preferredChatIcon(id, title));
    expect(chatIcon(id, short)).toBe(chatIcon(id, title));
  }
});

test("the menu names the chat without the key too, whether the task is loaded or not", () => {
  const threads = [thread("T-554: QR self-serve for shops", { taskId: "t1", unreadCount: 1 })], ask = [{ id: "q", status: "pending", title: "A key", threadId: "c1" } as unknown as SecretRequest];
  for (const tasks of [[task({ threadId: "c1" })], []]) for (const secretRequests of [[], ask]) expect(news({ threads, tasks, secretRequests, runs: [] }).map((item) => item.title)).toEqual(["QR self-serve for shops"]);
});

test("search shows the key at the end of the row, and finds the chat by it and by its number alone", async () => {
  const none = { apps: [], automations: [], clips: [] }, lists = { projects: [], matters: [], tasks: [] };
  const items = helmItems({ ...lists, threads: [thread("T-554: QR self-serve for shops", { taskId: "t1", status: "archived" })] }, none);
  for (const typed of ["T-554", "554", "self-serve"]) expect(searchSections(items, typed)).toMatchObject([{ items: [{ key: "chat:c1", title: "QR self-serve for shops", detail: "T-554 · Archived" }] }]);
  const call = (async (method: string) => { if (method === "threads.search") return { items: [{ threadId: "c1", taskId: "t1", title: "T-554: QR self-serve for shops", updatedAt: AT }, { threadId: "c2", taskId: "t1", title: "T-554: QR self-serve for shops", messageId: "m1", snippet: "the 554 codes", updatedAt: AT }] }; throw new Error("no"); }) as never;
  expect(await searchHelmd({ call, threads: [], tasks: [] }, "554")).toMatchObject([{ title: "QR self-serve for shops", detail: "T-554" }, { title: "QR self-serve for shops", detail: "T-554 · the 554 codes" }]);
});
