import { beforeEach, expect, jest, test } from "bun:test";
import { QuietTimeConfig, type AgentRun, type SecretRequest, type Thread } from "@helm/protocol";
import { Model } from "../../ardia-plugin/src/model";
import { Notices, type ShownNotice } from "../../electron/notices";
import { news, questions } from "../lib/attention";
import { AppNotices, READ_WAIT_MS } from "../lib/app-notices";
import type { SystemNotice } from "../lib/desktop-bridge";
import { ASK_WAIT_MS, chatOnScreen, ON_SCREEN_MS, WaitingNotices } from "../lib/waiting-notices";
import { chatAsking } from "../lib/question-on-screen";

const AT = "2026-01-10T12:00:00.000Z";
const thread = (id: string, more: object = {}) => ({ id, title: `Chat ${id}`, kind: "side_chat", status: "active", unreadCount: 0, createdAt: AT, updatedAt: AT, ...more }) as unknown as Thread;
const ask = (id: string, more: object = {}) => ({ id, status: "pending", title: "Staging API key", ...more }) as unknown as SecretRequest;
const run = (id: string, status: string, more: object = {}) => ({ id, status, ...more }) as unknown as AgentRun;
const NIGHT = QuietTimeConfig.parse({ enabled: true, startHour: 22, endHour: 7, timezone: "UTC" });

/** The hidden page with a system that shows its notifications, on a clock of our own. `restart`: the app starts again with what it stored. */
function page(front: boolean | undefined = true) {
  let clock = Date.parse("2026-01-10T12:00:00Z");
  jest.useFakeTimers(); jest.setSystemTime(clock);
  const stored = new Map<string, string>(), sent: SystemNotice[] = [], made: { body: string; closed: boolean }[] = [];
  const state = { mode: "live", threads: [thread("a"), thread("b")], tasks: [], secretRequests: [] as SecretRequest[], runs: [] as AgentRun[], quiet: QuietTimeConfig.parse({}), notLoaded: [] as string[] };
  const system = new Notices({ make: (body) => { const item = { body, closed: false }; made.push(item); return { on: () => {}, show: () => {}, close: () => { item.closed = true; } } satisfies ShownNotice; }, open: () => {}, ardiaInFront: () => front });
  const bridge = { notice: (item: SystemNotice) => { sent.push(item); system.show(item.text, item.at, item.read, item.asks); }, noticeRead: (id: string) => system.chatRead(id), noticeAnswered: (id?: string) => system.answered(id) };
  const start = () => new WaitingNotices(() => bridge, () => state as never, { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => { stored.set(key, value); } }, () => clock);
  let waiting = start();
  const replies = new AppNotices(() => bridge, () => clock, (chat) => waiting.asks(chat));
  return {
    state, sent, replies, system, stored, texts: () => sent.map((item) => item.text), left: () => made.filter((item) => !item.closed).map((item) => item.body),
    pass: (ms: number) => { for (let left = ms; left > 0; left -= 500) { clock += 500; jest.setSystemTime(clock); jest.advanceTimersByTime(500); } },
    change: (more: object) => { Object.assign(state, more); waiting.update(); }, restart: () => { jest.clearAllTimers(); waiting = start(); waiting.update(); },
    at: (time: string) => { clock = Date.parse(time); jest.setSystemTime(clock); }, now: () => clock,
  };
}
beforeEach(() => { chatOnScreen("a", false); chatOnScreen("b", false); return () => { jest.useRealTimers(); }; });

test("a question is said once with the chat's name, never with what is asked for, and a click has a place to go", () => {
  const it = page();
  it.change({ secretRequests: [ask("q1", { threadId: "a" })] }); expect(it.sent).toEqual([]);
  it.pass(ASK_WAIT_MS); expect(it.sent).toEqual([{ text: "Waiting for you · Chat a", at: { place: "chat", id: "a" }, asks: true }]);
  it.change({}); it.pass(60_000); expect(it.sent).toHaveLength(1);
  // Another one in the same chat is news, and takes the first one's place.
  it.change({ secretRequests: [ask("q1", { threadId: "a" }), ask("q2", { threadId: "a" })] }); it.pass(ASK_WAIT_MS);
  expect(it.sent).toHaveLength(2); expect(it.left()).toEqual(["Waiting for you · Chat a"]);
  expect(JSON.stringify([it.sent, [...it.stored]])).not.toContain("Staging");
});

test("one without a chat leads to where it is answered", () => {
  const it = page(); it.change({ secretRequests: [ask("q1")] }); it.pass(ASK_WAIT_MS);
  expect(it.sent).toEqual([{ text: "Waiting for you", at: { place: "settings", tab: "secrets" }, asks: true }]);
  it.change({ secretRequests: [] }); expect(it.left()).toEqual([]);
});

test("answered, here or on another device, it goes; answered at once, it is never said", () => {
  const it = page(); it.change({ secretRequests: [ask("q1", { threadId: "a" }), ask("q2", { threadId: "b" })] }); it.pass(500); it.change({ secretRequests: [ask("q1", { threadId: "a" })] }); it.pass(5000);
  expect(it.texts()).toEqual(["Waiting for you · Chat a"]);
  it.system.chatRead("a"); expect(it.left()).toHaveLength(1);
  it.change({ secretRequests: [] }); expect(it.left()).toEqual([]);
});

test("it takes the place of an older reply, and a reply while it is open adds none", () => {
  const it = page(), reply = { text: "Reply ready · Chat a", at: { place: "chat", id: "a" } as const, reply: true };
  it.replies.send(reply); it.pass(READ_WAIT_MS); expect(it.left()).toEqual(["Reply ready · Chat a"]);
  it.change({ secretRequests: [ask("q1", { threadId: "a" })] }); it.pass(ASK_WAIT_MS); expect(it.left()).toEqual(["Waiting for you · Chat a"]);
  it.replies.send(reply); it.pass(READ_WAIT_MS); expect(it.left()).toEqual(["Waiting for you · Chat a"]);
  it.change({ secretRequests: [] }); it.replies.send(reply); it.pass(READ_WAIT_MS); expect(it.left()).toEqual(["Reply ready · Chat a"]);
});

test("not said again after a restart of the app or a lost connection, but one that came meanwhile is", () => {
  const it = page(), q1 = ask("q1", { threadId: "a" }); it.change({ secretRequests: [q1] }); it.pass(ASK_WAIT_MS);
  it.change({ mode: "connecting", secretRequests: [] }); expect(it.left()).toHaveLength(1); it.pass(5000); it.change({ mode: "live", secretRequests: [q1] }); it.pass(5000); expect(it.sent).toHaveLength(1);
  Object.assign(it.state, { secretRequests: [q1, ask("q2", { threadId: "b" })] }); it.restart(); it.pass(5000);
  expect(it.texts()).toEqual(["Waiting for you · Chat a", "Waiting for you · Chat b"]);
});

test("Quiet Time: nothing in it; what is still open when it ends is said then, once", () => {
  const it = page(); it.at("2026-01-10T23:00:00Z"); it.change({ quiet: NIGHT, secretRequests: [ask("q1", { threadId: "a" }), ask("q2", { threadId: "b" })] });
  it.pass(60 * 60_000); expect(it.sent).toEqual([]);
  it.change({ secretRequests: [ask("q1", { threadId: "a" })] }); it.at("2026-01-11T06:59:00Z"); it.pass(30_000); expect(it.sent).toEqual([]);
  it.pass(61_000); expect(it.texts()).toEqual(["Waiting for you · Chat a"]);
  it.pass(120_000); expect(it.sent).toHaveLength(1);
});

test("none for a chat that is on screen in front; with another app in front, or once the page is gone, there is one", () => {
  for (const [front, on, count] of [[true, 0, 0], [undefined, 0, 0], [false, 0, 1], [true, ON_SCREEN_MS + 1, 1]] as const) {
    const it = page(front); chatOnScreen("a", true, it.now() - on); it.change({ secretRequests: [ask("q1", { threadId: "a" })] }); it.pass(ASK_WAIT_MS);
    expect(it.left()).toHaveLength(count); chatOnScreen("a", false);
  }
});

test("a page that closed without a word hides no later question", () => {
  const it = page(); chatOnScreen("a", true, it.now()); it.pass(10_000); it.change({ secretRequests: [ask("q1", { threadId: "a" })] }); it.pass(ASK_WAIT_MS);
  expect(it.left()).toHaveLength(1);
});

test("a question whose chat is archived is said again where it shows now, and its old notification goes", () => {
  const it = page(); it.change({ threads: [thread("a", { taskId: "t" }), thread("b", { taskId: "t" })], secretRequests: [ask("q1", { threadId: "a", taskId: "t" })] }); it.pass(ASK_WAIT_MS);
  it.change({ threads: [thread("a", { taskId: "t", status: "archived" }), thread("b", { taskId: "t" })] }); it.pass(ASK_WAIT_MS);
  expect(it.left()).toEqual(["Waiting for you · Chat b"]); expect(it.sent).toHaveLength(2);
});

test("while a list is missing after a reconnect nothing is said or taken away", () => {
  const it = page(), q1 = ask("q1", { threadId: "a", runId: "r1" }), runs = [run("r1", "waiting_input", { threadId: "a" })];
  it.change({ secretRequests: [q1], runs }); it.pass(ASK_WAIT_MS);
  for (const [part, value] of [["secretRequests", []], ["threads", []]] as const) { it.change({ [part]: value, notLoaded: [part] }); it.pass(5000); it.change({ secretRequests: [q1], threads: [thread("a"), thread("b")], notLoaded: [] }); it.pass(5000); }
  it.change({ quiet: NIGHT, notLoaded: ["quiet"], secretRequests: [q1, ask("q2", { threadId: "b" })] }); it.pass(5000);
  expect(it.texts()).toEqual(["Waiting for you · Chat a"]); expect(it.left()).toHaveLength(1);
  it.change({ notLoaded: [] }); it.pass(ASK_WAIT_MS * 2); expect(it.sent).toHaveLength(2);
});

test("the page that says it is loaded anew: a notification from before still goes once answered", () => {
  const it = page(); it.change({ secretRequests: [ask("q1", { threadId: "a" })] }); it.pass(ASK_WAIT_MS); it.restart(); it.change({ secretRequests: [] });
  expect(it.left()).toEqual([]);
});

test("a run that waits counts even if its form isn't here, once for each time it waits", () => {
  const it = page(); it.change({ runs: [run("r1", "waiting_input", { threadId: "a" })] }); it.pass(ASK_WAIT_MS); expect(it.texts()).toEqual(["Waiting for you · Chat a"]);
  expect(news(it.state as never)).toEqual([{ kind: "waiting", id: "a", title: "Chat a" }]);
  it.change({ runs: [run("r1", "running", { threadId: "a" })] }); expect(it.left()).toEqual([]);
  it.change({ runs: [run("r1", "waiting_input", { threadId: "a" })] }); it.pass(ASK_WAIT_MS); expect(it.sent).toHaveLength(2);
  // Asked again before this computer heard that it went on: known by its summary, which is kept nowhere.
  it.change({ runs: [run("r1", "waiting_input", { threadId: "a", summary: "Waiting for secret input: Billing key" })] }); it.pass(ASK_WAIT_MS); expect(it.sent).toHaveLength(3);
  expect(JSON.stringify([...it.stored])).not.toContain("Billing");
  // It can't be answered here, so a reply in that chat is still news.
  it.replies.send({ text: "Reply ready · Chat a", at: { place: "chat", id: "a" }, reply: true }); it.pass(READ_WAIT_MS); expect(it.texts().at(-1)).toBe("Reply ready · Chat a");
  // A computer that was switched off for good never says that it is over.
  it.change({ runs: [run("r1", "waiting_input", { threadId: "a", startedAt: new Date(it.now() - 25 * 3_600_000).toISOString() })] }); expect(news(it.state as never)).toEqual([]);
  // With its form it is one question, not two.
  expect(questions({ ...it.state, secretRequests: [ask("q", { threadId: "a", runId: "r1" })] } as never)).toHaveLength(1);
});

test("a page that shows the work a chat handed out shows that chat's question", () => {
  const threads = [thread("a"), thread("w", { handoff: {}, parentThreadId: "a" })], state = { mode: "live", threads, runs: [], secretRequests: [ask("q", { threadId: "w" })], chatDraft: false, chatHistoryOpen: false } as never as Parameters<typeof chatAsking>[0];
  for (const [threadId, id] of [["a", "a"], ["w", "a"], ["b", undefined]]) expect(chatAsking({ ...state, threadId } as never)?.chat).toBe(id as string);
  expect(chatAsking({ ...state, threadId: "a", chatHistoryOpen: true } as never)).toBeUndefined();
});

test("the sidebar's mark, the menu and its number always name the same chats", () => {
  let seed = 7; const pick = <T,>(items: readonly T[]) => items[(seed = (seed * 48271) % 2147483647) % items.length]!;
  for (let round = 0; round < 400; round++) {
    const ids = ["a", "b", "c", "d", "e", "f"], tasks = [undefined, "t1", "t2"];
    const threads = ids.map((id, index) => thread(id, { status: pick(["active", "active", "active", "archived"]), kind: pick(["side_chat", "task_thread", "system_internal"]), taskId: pick(tasks), createdAt: pick(["1", "2"]), ...(index && pick([true, false]) && { handoff: {}, parentThreadId: ids[index - 1] }) }));
    const more = () => ({ threadId: pick([...ids, "gone", undefined]), taskId: pick(tasks) });
    const runs = ["r1", "r2"].map((id) => run(id, pick(["running", "waiting_input", "completed"]), { ...more(), threadId: pick(ids) }));
    const secretRequests = ["q1", "q2"].map((id) => ask(id, { ...more(), runId: pick(["r1", undefined]), status: pick(["pending", "provided"]) }));
    const menu = news({ threads, runs, secretRequests, tasks: [] }).filter((item) => item.kind === "waiting" && item.id).map((item) => item.id!).sort();
    // The plugin loads active chats only.
    const model = new Model(); model.load(threads.filter((item) => item.status === "active") as never, runs as never, secretRequests as never, []);
    expect(threads.filter((item) => model.listed(item as never) && model.mark(item.id) === "waiting").map((item): string => item.id).sort()).toEqual(menu);
  }
});
