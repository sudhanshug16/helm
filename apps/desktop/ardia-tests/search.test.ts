import { beforeEach, expect, mock, test } from "bun:test";

type Tab = { id: string; url: string; title: string; private: boolean; windowId: string; profile: string; unloaded?: boolean; lastActiveAt?: number };
let tabs: Tab[], front: string, keys: string[], asked: [string, any][], printed: string[], brought: string[], opened: [string, any][], hear: (event: any) => void, scripts: any[], mac = false;
const event = { on: (listener: any) => { hear = listener; } };
mock.module("ardia/browser", () => ({
  windows: () => [{ id: "w", private: false }, { id: "p", private: true }],
  call: async (method: string, params: any) => {
    asked.push([method, params]);
    if (method === "windows.geometry") return { frame: [1, 2, 3, 4] };
    if (method === "bookmarks.search") return params.offset ? { items: [{ id: "b3", title: "Deep", url: "https://deep.test/" }], nextOffset: null }
      : { items: [{ id: "b1", title: "Notes", url: "https://notes.test/" }, { id: "b2", title: "Run me", url: "javascript:alert(1)" }, { id: "f", title: "Folder" }], nextOffset: 3 };
    if (method === "history.search") return { items: [{ url: "http://helm.localhost:1/app/?popout=section:board&bare=1", lastVisit: 5 }, { url: "https://elsewhere.test/?q=popout=section", lastVisit: 6 }] };
    if (method === "windows.get") return { kind: "normal" };
    if (method === "bookmarks.get") { const url = { b1: "https://notes.test/", b2: "javascript:alert(1)" }[params.id as string]; if (!url) throw new Error("not_found"); return { url }; }
    if (method === "tabs.focus") brought.push(params.tab);
  },
}));
mock.module("ardia/cdp", () => ({ event: { on() {} }, detached: { on() {} }, attach: async (tab: string) => ({ session: tab }), detach: async () => {}, send: async (session: string, _method: string, { expression }: any) => { if (expression.includes("print()")) printed.push(session); } }));
mock.module("ardia/extensions", () => ({ message: event, reply: () => {} }));
mock.module("ardia/fs", () => ({ paths: () => ({ homeDir: mac ? "/Users/me" : "/home/me" }), readText: async () => "" }));
mock.module("ardia/scripts", () => ({ registerScript: (script: any) => scripts.push(script) }));
mock.module("ardia/shortcuts", () => ({ register: async (command: string, chord: string) => { keys.push(`${command} ${chord}`); }, unregister: async () => { keys.push("none"); } }));
mock.module("ardia/tabs", () => ({ active: () => tabs.find((tab) => tab.id === front) ?? null, list: () => tabs, activate: async () => {}, close: async () => {}, navigate: async () => {}, open: async (url: string, where: any) => { opened.push([url, where]); return ""; }, activeChanged: { on() {} }, closed: { on() {} }, updated: { on() {} } }));
mock.module("ardia/theme", () => ({ isDark: () => true }));
mock.module("ardia/chrome", () => ({ notify: async () => {}, registerSlot: async () => 1, unregister: async () => {} }));
mock.module("ardia/net", () => ({ close: () => {}, closed: event, fetch: async () => ({}), message: event, send: async () => {}, websocket: async () => ({ id: 1 }) }));
mock.module("ardia/secrets", () => ({ get: async () => null }));
const { openSearch, searchKey, startSearch } = await import("../ardia-plugin/src/search.ts");
const { helm } = await import("../ardia-plugin/src/store.ts");

let app: [string, any][], answer: () => Promise<unknown>;
const settled = () => Bun.sleep(5);
beforeEach(async () => {
  asked = []; printed = []; brought = []; opened = []; scripts = []; app = []; keys = []; mac = false; answer = async () => ({ open: true });
  tabs = [{ id: "mine", url: "https://a.test/", title: "Mine", private: false, windowId: "w", profile: "x", lastActiveAt: 9 }, { id: "other", url: "https://b.test/", title: "Other", private: false, windowId: "w", profile: "x" },
    { id: "secret", url: "https://secret.test/", title: "Secret", private: true, windowId: "p", profile: "x" }, { id: "loading", url: "https://secret2.test/", title: "Secret too", private: false, windowId: "p", profile: "x" }];
  front = "mine"; helm.app = true; helm.link.state = "live"; helm.link.base = "http://helm.localhost:1";
  helm.link.app = async (method: string, params: any) => { app.push([method, params]); return answer(); };
  startSearch(); await settled();
});

test("the panel gets the open tabs, then the bookmarks and Helm's own pages, and nothing of a private window", async () => {
  await openSearch();
  expect(app).toEqual([
    ["search.open", { sent: expect.any(Number), frame: [1, 2, 3, 4], dark: true, tabs: [{ id: "mine", title: "Mine", url: "https://a.test/", at: 9, here: true }, { id: "other", title: "Other", url: "https://b.test/" }] }],
    ["search.more", { bookmarks: [{ id: "b1", title: "Notes", url: "https://notes.test/" }, { id: "b3", title: "Deep", url: "https://deep.test/" }], visits: [{ url: "http://helm.localhost:1/app/?popout=section:board&bare=1", at: 5 }] }],
  ]);
  expect(JSON.stringify(app)).not.toContain("secret");
});

test("a chat's tab nobody opened yet isn't somewhere the person was, and a tab with a very long address is still there", async () => {
  tabs = [{ ...tabs[0]!, id: "added", url: "http://helm.localhost:1/app/?popout=section:agents&bare=1#thread=a", unloaded: true }, { ...tabs[0]!, id: "asleep", unloaded: true }, { ...tabs[1]!, url: `https://b.test/${"x".repeat(5000)}` }];
  await openSearch();
  const sent = app[0]![1].tabs;
  expect(sent.map((tab: any) => [tab.id, tab.at])).toEqual([["added", undefined], ["asleep", 9], ["other", undefined]]);
  expect(sent[2].url).toHaveLength(2000);
});

test("a second press closes it, and then there is nothing more to hand over", async () => {
  answer = async () => ({ open: false });
  await openSearch();
  expect(app.map(([method]) => method)).toEqual(["search.open"]);
});

test("in a private window it is Print, and the app hears nothing", async () => {
  front = "secret"; await openSearch(); await settled();
  expect([app, printed]).toEqual([[], ["secret"]]);
});

test("when the app doesn't answer the person gets Print, now and at the next press", async () => {
  answer = async () => { throw new Error("search.open: 503"); };
  await openSearch(); await settled();
  expect([printed, keys.at(-1), helm.app]).toEqual([["mine"], "none", false]);
  await openSearch(); await settled();
  expect([printed.length, app.length]).toEqual([2, 1]);
});

test("the key is Helm's only while the panel can open: not without the app, nor in a private window", async () => {
  helm.app = false; searchKey(); await settled(); keys = [];
  helm.app = true; searchKey(); searchKey(); await settled();
  front = "secret"; searchKey(); await settled();
  front = "mine"; searchKey(); await settled();
  expect(keys).toEqual(["helm.search mod-p", "none", "helm.search mod-p"]);
});

test("a chosen tab comes forward and a bookmark opens beside the tab in front; nothing private, gone or that is a script", async () => {
  await helm.link.onTab("other");
  await helm.link.onTab("b1");
  for (const id of ["secret", "gone", "b2"]) await expect(helm.link.onTab(id)).rejects.toThrow("gone");
  expect(opened).toEqual([["https://notes.test/", { after: "mine", windowId: "w", profile: "x" }]]);
  expect(brought).toEqual(["other"]);
});

test("pages on Linux pass the key on; on a Mac Ardia does it and no page gets a script", async () => {
  expect(scripts).toHaveLength(1);
  hear({ client: 1, topic: "search", requestId: 1 }); await settled();
  expect(app[0]![0]).toBe("search.open");
  mac = true; scripts = []; startSearch();
  expect(scripts).toEqual([]);
});
