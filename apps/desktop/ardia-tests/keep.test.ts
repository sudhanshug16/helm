import { beforeEach, expect, mock, test } from "bun:test";

type Tab = { id: string; windowId: string; profile: string; pinKind: string | null; private: boolean; title: string; splitId?: string };
let refuse = false, shared: string[] = [], tabs: Tab[], calls: [string, any][], restored: any[], sync: object, window: object, hear: Record<string, (event: any) => void> = {};
const event = (name: string) => ({ on: (listener: any) => { hear[name] = listener; } });
mock.module("ardia/browser", () => ({ call: async (method: string, params: any) => {
  if (method === "sync.status") return sync;
  if (method === "windows.get") return window;
  calls.push([method, params]);
  if (refuse) throw new Error("no_window");
  for (const id of params.tabs) tabs.find((tab) => tab.id === id)!.pinKind = "tile";
} }));
for (const [name, keys] of Object.entries({ net: ["close", "closed", "fetch", "message", "send", "websocket"], fs: ["paths", "readText"], secrets: ["get"], cdp: ["attach", "detach", "send"], chrome: ["notify"], scripts: ["registerScript"], storage: ["get", "set"] })) mock.module(`ardia/${name}`, () => Object.fromEntries(keys.map((key) => [key, () => {}])));
mock.module("ardia/state", () => ({ changed: event("changed") }));
mock.module("ardia/tabs", () => ({
  list: () => tabs.map((tab) => ({ ...tab })), active: () => null, closed: event("closed"), opened: event("opened"), updated: event("updated"),
  layout: ({ windowId }: { windowId: string }) => ({ tabs: tabs.filter((tab) => tab.windowId === windowId).map((tab) => ({ url: `https://${tab.id}/`, ...tab, homeUrl: `https://${tab.id}/home`, customTitle: null, folderId: null, pinKey: shared.includes(tab.id) ? "one" : `key-${tab.id}` })), folders: [] }),
  restoreLayout: async (options: any) => { restored.push(options); },
}));
const { keepBookmarks } = await import("../ardia-plugin/src/keep.ts");
const { helm } = await import("../ardia-plugin/src/store.ts");

const tile = (id: string, more: Partial<Tab> = {}): Tab => ({ id, windowId: "w", profile: "p", pinKind: "tile", private: false, title: id.toUpperCase(), ...more });
const unpin = (id: string, more: Partial<Tab> = {}) => { const tab = tabs.find((item) => item.id === id)!; Object.assign(tab, { pinKind: null }, more); hear.updated!({ ...tab }); };
const later = () => Bun.sleep(40);
let turn = 0;
beforeEach(() => {
  // Ids of their own: what was put back once is remembered for a minute.
  turn++; tabs = ["a", "b", "c"].map((id) => tile(id + turn)); calls = []; restored = []; helm.kept = [];
  refuse = false; shared = []; sync = { enabled: false }; window = { kind: "normal", tabsShown: true };
  keepBookmarks();
});
const id = (name: string) => name + turn;

test("a tile goes back to its place with its home, as the same tab, and the line names it", async () => {
  unpin(id("b")); await later();
  expect(calls).toEqual([["pins.createFolder", { tabs: [id("b")] }]]);
  expect(restored).toHaveLength(1);
  expect(restored[0].tabs.map((tab: any) => [tab.id, tab.pinKey, tab.homeUrl, tab.folderId])).toEqual(["b", "c"].map((name) => [id(name), id(name), `https://${id(name)}/home`, null]));
  expect(helm.kept).toEqual([id("B")]);
});

test("a page that hasn't said its name yet goes by its site", async () => {
  tabs[0]!.title = ""; hear.updated!({ ...tabs[0]! }); await Bun.sleep(300);
  unpin(id("a")); await later();
  expect(helm.kept).toEqual([id("a")]);
});

test("several at once are one step and one line; again soon after, they stay unpinned", async () => {
  unpin(id("a")); unpin(id("c")); await later();
  expect([calls.length, restored.length, helm.kept.length]).toEqual([1, 1, 2]);
  // A drag into a group comes as two changes.
  unpin(id("a")); unpin(id("a")); await later();
  expect(calls).toHaveLength(1);
});

test("it stands where another computer may have done it, where nobody would see the line, and in a split, a private window or another one", async () => {
  const stands = async () => { await later(); expect([calls, restored, helm.kept]).toEqual([[], [], []]); };
  sync = { enabled: true }; unpin(id("a")); await stands();
  sync = { enabled: false }; window = { kind: "normal", tabsShown: false }; unpin(id("b")); await stands();
  window = { kind: "normal", tabsShown: true };
  unpin(id("c"), { splitId: "s" }); await stands();
});
test("not in a private window, nor for a tab that went to another window or was closed", async () => {
  unpin(id("a"), { private: true }); unpin(id("b"), { windowId: "other" });
  unpin(id("c")); tabs.pop();
  await later();
  expect([calls, restored, helm.kept]).toEqual([[], [], []]);
});

test("the person's own new order stays; only the lost one is put in, behind the one it was behind", async () => {
  // A page whose title never rests must not keep the plugin from noticing.
  tabs.reverse();
  for (let i = 0; i < 8; i++) { hear.changed!({ changedTabs: ["x"], removedTabs: [], changedWindows: [] }); await Bun.sleep(50); }
  unpin(id("b")); await later();
  expect(restored[0].tabs.map((tab: any) => tab.id)).toEqual([id("b"), id("a")]);
});

test("it stands where putting it back could spoil something: an address Ardia won't take, the same bookmark in two windows", async () => {
  (tabs[2] as any).url = "data:text/html,x"; unpin(id("a")); await later();
  expect(calls).toEqual([]);
  (tabs[2] as any).url = "https://c/"; tabs.push(tile(id("copy"), { windowId: "w2" })); shared = [id("b"), id("copy")];
  hear.changed!({ changedTabs: ["x"], removedTabs: [], changedWindows: [] }); await Bun.sleep(300);
  unpin(id("b")); await later();
  expect([calls, helm.kept]).toEqual([[], []]);
});

test("when Ardia refuses, nothing is said, and the next time it goes as well", async () => {
  refuse = true; unpin(id("a")); await later();
  expect([calls.length, restored, helm.kept]).toEqual([1, [], []]);
  tabs[0]!.pinKind = "tile"; hear.changed!({ changedTabs: ["x"], removedTabs: [], changedWindows: [] }); await Bun.sleep(300);
  refuse = false; unpin(id("a")); await later();
  expect(calls).toHaveLength(1);
});
