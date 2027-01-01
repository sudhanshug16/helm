import assert from "node:assert/strict";
import { test } from "bun:test";
import { Model, appsUrl, boardUrl, chatOf, chatUrl, historyUrl, keysText, newChatUrl, pageOf, settingsUrl, tabFor, type Thread } from "../ardia-plugin/src/model";
import { svgImage } from "../ardia-plugin/src/svg";

const thread = (id: string, more: Partial<Thread> = {}): Thread =>
  ({ id, title: id, kind: "side_chat", status: "active", unreadCount: 0, createdAt: "2026-12-29T00:00:00Z", updatedAt: `2026-12-29T00:00:0${id.length}Z`, ...more });
const model = (threads: Thread[], runs: any[] = [], asks: any[] = [], tasks: any[] = []) => {
  const made = new Model(); made.load(threads, runs, asks, tasks); return made;
};
const ids = (list: Thread[]) => list.map((item) => item.id);

test("the first time brings the recent chats, later only chats with news", () => {
  const all = ["a", "bb", "ccc", "dddd", "eeeee"].map((id) => thread(id));
  assert.deepEqual(ids(model(all).missing(new Set(), {}, true)), ["bb", "ccc", "dddd", "eeeee"]);
  assert.deepEqual(ids(model(all).missing(new Set(), {}, false)), []);
  const news = model([...all, thread("u", { unreadCount: 1 }), thread("r"), thread("w")],
    [{ id: "1", threadId: "r", status: "queued" }], [{ id: "2", threadId: "w", status: "pending" }]);
  assert.deepEqual(new Set(ids(news.missing(new Set(["u"]), {}, false))), new Set(["r", "w"]));
});

test("a closed chat stays closed until something new happens", () => {
  const closed = { u: { at: "2026-12-29T00:00:05Z", waiting: true } };
  const at = (more: Partial<Thread>, asks: any[] = []) => ids(model([thread("u", more)], [{ id: "1", threadId: "u", status: "running" }], asks).missing(new Set(), closed, false));
  assert.deepEqual(at({ unreadCount: 1, updatedAt: "2026-12-29T00:00:05Z" }), []);
  assert.deepEqual(at({}, [{ id: "2", threadId: "u", status: "pending" }]), []);
  assert.deepEqual(at({ unreadCount: 1, updatedAt: "2026-12-29T00:00:06Z" }), ["u"]);
});

test("one mark per row, and waiting wins", () => {
  const made = model([thread("a", { unreadCount: 2, taskId: "t" })], [{ id: "1", threadId: "a", status: "running" }], [{ id: "2", taskId: "t", status: "pending" }]);
  assert.equal(made.mark("a"), "waiting");
  assert.equal(made.apply({ type: "secret_request.resolved", request: { id: "2", status: "fulfilled" } }), true);
  assert.equal(made.mark("a"), "running");
  made.apply({ type: "run.finished", run: { id: "1", threadId: "a", status: "completed" } });
  assert.equal(made.mark("a"), "unread");
  // Skipped (missed or called off) is done too, never stuck as running.
  made.apply({ type: "run.started", run: { id: "2", threadId: "a", status: "queued" } });
  assert.equal(made.mark("a"), "running");
  made.apply({ type: "run.finished", run: { id: "2", threadId: "a", status: "skipped" } });
  assert.equal(made.mark("a"), "unread");
  assert.equal(made.apply({ type: "message.delta" }), false);
});

test("a secret asked for by a chat's subagent marks the chat, which is the only row there is", () => {
  const made = model([thread("a"), thread("sub", { handoff: {} as never, parentThreadId: "a" }), thread("b"), thread("branch", { parentThreadId: "b" })], [],
    [{ id: "1", threadId: "sub", status: "pending" }, { id: "2", threadId: "branch", status: "pending" }]);
  assert.equal(made.mark("a"), "waiting");
  assert.equal(made.mark("b"), null);
  assert.equal(made.mark("branch"), "waiting");
  assert.deepEqual(ids(made.missing(new Set(["branch"]), {}, false)), ["a"]);
});

test("hidden and archived chats never get a tab", () => {
  const made = model([thread("a", { unreadCount: 1, handoff: {} }), thread("b", { unreadCount: 1, kind: "system_internal" }), thread("c", { unreadCount: 1, status: "archived" })]);
  assert.deepEqual(made.missing(new Set(), {}, true), []);
  assert.deepEqual(made.gone(new Set(["a", "c"])), ["c"]);
});

test("chat addresses round-trip and other pages are not chats", () => {
  const base = "http://127.0.0.1:47242";
  assert.equal(chatOf(base, chatUrl(base, "thr_1")), "thr_1");
  assert.equal(chatOf(base, newChatUrl(base)), "new");
  assert.equal(chatOf(base, "https://evil.example/app/?x#thread=thr_1"), undefined);
});

test("inline images are correct base64", () => {
  for (const text of ["<svg/>", "<svg />", "<svg  />"]) assert.equal(svgImage(text), `data:image/svg+xml;base64,${Buffer.from(text).toString("base64")}`);
});

test("only Helm's own places can be opened", () => {
  const base = "http://helm.localhost:4242", app = `${base}/app/?popout=section:`;
  const good: [string, string][] = [["agents&bare=1#thread=thr_1", "chat"], ["agents&bare=1#thread=thr_1&message=msg_1", "chat"], ["agents&bare=1#new", "new"], ["agents&bare=1#history", "chats"],
    ["board&bare=1", "board"], ["board&bare=1#task=tsk_1", "board"], ["apps&bare=1#app=app_1&page=pg_1", "apps"], ["apps&bare=1#automations", "automations"], ["apps&bare=1#scripted=daily.sync", "automations"], ["apps&bare=1#schedules", "automations"],
    ["clips&bare=1#clip=clip_1", "clips"], ["memory&bare=1", "memory"], ["settings&bare=1#tab=secrets", "settings"],
    ["settings&bare=1#tab=hub&join=https%3A%2F%2Fhub.example.com%2Fjoin%2Fdevice%2Ftok_1-a", "settings"]];
  for (const [url, kind] of good) assert.equal(pageOf(base, app + url)?.kind, kind, url);
  for (const url of [`${app}agents&bare=1`, `${app}agents&bare=1#new&ask=delete%20it&key=k`, `${app}browser&bare=1`, `${app}constructor&bare=1`, `${app}board`, `${app}board&bare=1&x=1`, `${app}board&bare=1#task=a/b`,
    `${app}board&bare=1#task=a\nb`, `${base}/api/rpc`, `${base}.evil.example/app/?popout=section:board&bare=1`, "https://evil.example/", "javascript:alert(1)", "file:///etc/passwd", ""]) assert.equal(pageOf(base, url), undefined, url);
  assert.equal(pageOf("", "/app/?popout=section:board&bare=1"), undefined);
});

test("a place goes to the tab that has it", () => {
  const base = "http://127.0.0.1:47242", tab = (url: string) => ({ url });
  const find = (url: string, ...urls: string[]) => { const found = tabFor(base, url, urls.map(tab)); return found && [found.tab.url, found.go]; };
  const board = boardUrl(base), apps = appsUrl(base), task = `${board}#task=tsk_1`, app = `${apps}#app=app_1`;
  assert.equal(find(board, chatUrl(base, "a"), "https://example.com/"), undefined);
  assert.deepEqual(find(board, task), [task, true]);
  assert.deepEqual(find(task, board), [board, false]);
  assert.deepEqual(find(task, board, task), [task, true]);
  assert.deepEqual(find(`${settingsUrl(base)}#tab=hub`, settingsUrl(base)), [settingsUrl(base), false]);
  // An open App is work in progress: another App doesn't take its tab.
  assert.equal(find(`${apps}#app=app_2`, app), undefined);
  assert.deepEqual(find(`${apps}#app=app_2`, app, apps), [apps, false]);
  assert.deepEqual(find(apps, app), [app, true]);
  assert.equal(find(`${apps}#automations`, apps), undefined);
  assert.deepEqual(find(chatUrl(base, "a"), chatUrl(base, "b"), chatUrl(base, "a")), [chatUrl(base, "a"), true]);
  assert.deepEqual(find(`${chatUrl(base, "a")}&message=m`, chatUrl(base, "a")), [chatUrl(base, "a"), false]);
  assert.equal(find(historyUrl(base), chatUrl(base, "a"), newChatUrl(base)), undefined);
});

test("Work counts tasks that wait for an answer", () => {
  const task = (id: string, more = {}) => ({ id, key: id, title: id, status: "working", ...more });
  const ask = (id: string, more: any) => ({ id, status: "pending", ...more });
  const made = model([], [], [ask("1", { taskId: "a" }), ask("2", { taskId: "a" }), ask("3", { threadId: "thr" }), ask("4", { taskId: "old" }), ask("5", { threadId: "chat" })],
    [task("a"), task("b", { threadId: "thr" }), task("c"), task("old", { status: "shipped" })]);
  assert.equal(made.waitingTasks(), 2);
});

test("a shortcut reads as people write it", () => {
  assert.equal(keysText("CommandOrControl+J", true), "⌘J");
  assert.equal(keysText("CommandOrControl+J", false), "Ctrl+J");
  assert.equal(keysText("CommandOrControl+Shift+Alt+Space", true), "⌥⇧⌘Space");
  assert.equal(keysText("Alt+Shift+k", false), "Alt+Shift+K");
});
