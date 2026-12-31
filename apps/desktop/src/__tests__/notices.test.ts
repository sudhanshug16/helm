import { expect, test } from "bun:test";
import { newId, nowIso, type Thread } from "@helm/protocol";
import { noticePlace, Notices, type ShownNotice } from "../../electron/notices";
import { AppNotices, READ_WAIT_MS } from "../lib/app-notices";
import type { SystemNotice } from "../lib/desktop-bridge";
import type { HelmPlace } from "../lib/places-url";

/** A system with notifications: what it shows, and a way to click it. */
function system(front?: boolean) {
  const made: { body: string; shown: boolean; closed: boolean; click(): void }[] = [], opened: (HelmPlace | undefined)[] = [];
  const notices = new Notices({
    make: (body) => {
      const item = { body, shown: false, closed: false, click: () => {} }; made.push(item);
      return { on: (_, run) => { item.click = run; }, show: () => { item.shown = true; }, close: () => { item.closed = true; } } satisfies ShownNotice;
    },
    open: (at) => { opened.push(at); }, ardiaInFront: () => front,
  });
  return { notices, made, opened, left: () => made.filter((item) => !item.closed).map((item) => item.body) };
}
const chat = (id: string): HelmPlace => ({ place: "chat", id });

test("a click goes to what the notification is about, and takes it away", () => {
  const { notices, made, opened, left } = system();
  const about: (HelmPlace | undefined)[] = [chat("thr_1"), { place: "clips", id: "clp_1" }, { place: "clips" }, { place: "settings", tab: "updates" }, undefined];
  about.forEach((at, index) => notices.show(`notice ${index}`, at));
  for (const item of made) { expect(item.shown).toBe(true); item.click(); }
  expect(opened).toEqual(about);
  expect(left()).toEqual([]);
});

test("a newer one for the same chat replaces the older, others stay", () => {
  const { notices, made, opened, left } = system();
  notices.show("Reply ready · One", chat("thr_1")); notices.show("Reply ready · Two", chat("thr_2")); notices.show("Agent run failed: no", chat("thr_1"));
  expect(left()).toEqual(["Reply ready · Two", "Agent run failed: no"]);
  // Clicked in the moment it was replaced: it still goes there, and the newer one stays.
  made[0]!.click();
  expect(opened).toEqual([chat("thr_1")]);
  expect(left()).toEqual(["Reply ready · Two", "Agent run failed: no"]);
});

test("reading the chat takes its notification away; not many are held", () => {
  const { notices, left, made } = system();
  notices.show("Reply ready · One", chat("thr_1")); notices.show("Update failed", { place: "settings", tab: "updates" });
  notices.chatRead("thr_1"); notices.chatRead("thr_9");
  expect(left()).toEqual(["Update failed"]);
  for (let i = 0; i < 60; i++) notices.show(`reply ${i}`, chat(`thr_x${i}`));
  notices.chatRead("thr_x5"); expect(made.find((item) => item.body === "reply 5")!.closed).toBe(false);
  notices.chatRead("thr_x59"); expect(made.find((item) => item.body === "reply 59")!.closed).toBe(true);
});

test("a chat that is being read gets none while Ardia is in front, or where that can't be told", () => {
  for (const [front, count] of [[true, 0], [undefined, 0], [false, 1]] as const) {
    const { notices, made } = system(front);
    notices.show("Reply ready · One", chat("thr_1"), true);
    expect(made).toHaveLength(count);
    notices.show("Reply ready · One", chat("thr_1"));
    expect(made).toHaveLength(count + 1);
  }
});

test("the hidden page can only name one of Helm's places", () => {
  for (const at of [chat("thr_01ABC"), { place: "clips" }, { place: "clips", id: "clp_1" }, { place: "settings", tab: "pods" }, { place: "board", id: "tsk_1" }]) expect(noticePlace(at)).toEqual(at as HelmPlace);
  for (const bad of [undefined, null, "https://example.com", { place: "chat" }, { place: "chat", id: "a&b=c" }, { place: "chat", id: "../x" }, { place: "chat", id: 5 }, { place: "chat", id: "thr_1", url: "x" }, { place: "web", id: "x" }, { place: "constructor" }, { id: "thr_1" }]) expect(noticePlace(bad)).toBeUndefined();
});

test("the hidden page waits a moment to hear whether the chat was read", async () => {
  const sent: SystemNotice[] = [], read: string[] = [];
  const notices = new AppNotices(() => ({ notice: (item) => { sent.push(item); }, noticeRead: (id) => { read.push(id); } }));
  const thread = (id: Thread["id"], unreadCount: number, status: Thread["status"] = "active") => ({ id, unreadCount, status, updatedAt: nowIso() }) as Thread;
  const [a, b, c] = [newId("thread"), newId("thread"), newId("thread")];
  notices.send({ text: "Dictation failed", at: { place: "settings", tab: "dictation" } });
  expect(sent).toHaveLength(1);
  const before = [thread(a, 1), thread(b, 1), thread(c, 2)];
  notices.send({ text: "Reply ready · A", at: { place: "chat", id: a }, reply: true });
  notices.send({ text: "Reply ready · B", at: { place: "chat", id: b }, reply: true });
  const after = [thread(a, 0), before[1]!, thread(c, 2, "archived")]; notices.threads(before, after);
  expect(read).toEqual([a, c]);
  expect(sent).toHaveLength(1);
  // A failure is said at once, also when the chat was read a moment ago.
  notices.send({ text: "Agent run failed: no", at: { place: "chat", id: a } }); expect(sent.splice(1)).toEqual([{ text: "Agent run failed: no", at: { place: "chat", id: a } }]);
  await Bun.sleep(READ_WAIT_MS + 100);
  expect(sent.slice(1)).toEqual([{ text: "Reply ready · A", at: { place: "chat", id: a }, read: true }, { text: "Reply ready · B", at: { place: "chat", id: b } }]);
  // Read, and at once there is another reply nobody has seen.
  const read2 = [thread(a, 0), thread(b, 0), after[2]!]; notices.threads(after, read2); notices.threads(read2, [thread(a, 0), thread(b, 1), after[2]!]);
  notices.send({ text: "Reply ready · B again", at: { place: "chat", id: b }, reply: true }); await Bun.sleep(READ_WAIT_MS + 100);
  expect(sent.at(-1)).toEqual({ text: "Reply ready · B again", at: { place: "chat", id: b } });
});
