import { expect, test } from "bun:test";
import { IN_ALL, matchWord, mergeItems, PER_GROUP, scoreItem, searchSections, urlKey, type SearchItem } from "../search-list";
import { placeUrl } from "../places-url";

const BASE = "http://helm.localhost:4242", NOW = Date.parse("2026-01-10T12:00:00Z"), HOUR = 3_600_000;
const chat = (id: string, title: string, more: Partial<SearchItem> = {}): SearchItem => ({ key: `chat:${id}`, group: "Chats", title, target: { place: { place: "chat", id } }, ...more });
const chatUrl = (id: string) => placeUrl(BASE, { place: "chat", id });
const titles = (items: SearchItem[], typed: string, found: SearchItem[] = []) => searchSections(items, typed, found, NOW).map((section) => [section.title, ...section.items.map((item) => item.title)]);

test("a chat with an open tab shows once, under Helm's name for it, and goes to that tab", () => {
  const items = mergeItems(BASE, [chat("a", "Quarterly budget"), chat("b", "Budget for travel")], [{ id: "t1", title: "Helm", url: chatUrl("a"), at: NOW }], [], []);
  expect(titles(items, "budget")).toEqual([["Chats", "Quarterly budget", "Budget for travel"]]);
  expect(items.map((item) => item.target)).toEqual([{ tab: "t1" }, { place: { place: "chat", id: "b" } }]);
});

test("Helm's other pages and a task's own chat are recognised too", () => {
  const helm: SearchItem[] = [
    { key: "task:T1", also: ["chat:c1"], group: "Work", title: "Fix the login", target: { place: { place: "board", id: "T1" } } },
    { key: "place:board", group: "Helm", title: "Work", target: { place: { place: "board" } } },
    { key: "automation:n1", group: "Automations", title: "Nightly", target: { place: { place: "automations", id: "n1" } } },
  ];
  const items = mergeItems(BASE, helm, [{ id: "1", title: "", url: chatUrl("c1") }, { id: "2", title: "", url: placeUrl(BASE, { place: "board" }) }, { id: "3", title: "", url: placeUrl(BASE, { place: "automations", id: "n1" }) }], [], []);
  expect(items.map((item) => item.target)).toEqual([{ tab: "1" }, { tab: "2" }, { tab: "3" }]);
  // Not Helm's, though it looks like it.
  expect(urlKey(BASE, "http://helm.localhost:4242.evil.test/app/?popout=section:board")).toStartWith("url:");
});

test("a bookmark with an open tab is that tab, and of two tabs with one page the last used counts", () => {
  const url = "https://a.test/notes";
  const items = mergeItems(BASE, [], [{ id: "old", title: "Notes", url, at: 1 }, { id: "new", title: "Notes", url, at: 2 }], [{ id: "b1", title: "My notes", url: `${url}/` }, { id: "b2", title: "Recipes", url: "https://b.test/" }], []);
  expect(items.map((item) => [item.title, item.target])).toEqual([["Notes", { tab: "new" }], ["Recipes", { bookmark: "b2" }]]);
});

test("with nothing typed: where the person was last, also a chat whose tab is closed, without the tab in front and New Tabs", () => {
  const items = mergeItems(BASE, [chat("a", "Closed since"), chat("b", "Never opened", { at: NOW })],
    [{ id: "1", title: "Here", url: "https://here.test/", at: NOW, here: true }, { id: "2", title: "Before", url: "https://before.test/", at: NOW - 2 * HOUR }, { id: "3", title: "New Tab", url: "ardia://newtab", at: NOW }],
    [], [{ url: chatUrl("a"), at: NOW - HOUR }, { url: chatUrl("deleted"), at: NOW }]);
  expect(searchSections(items, " ", [], NOW)).toMatchObject([{ title: "Recent", items: [{ title: "Closed since" }, { title: "Before" }] }]);
});

test("whole words beat parts, every word has to fit, and letters in order find a title but not an address", () => {
  expect([matchWord("Budget", "budget"), matchWord("Budget plan", "bud"), matchWord("The budget", "budget"), matchWord("The budget", "bud"), matchWord("Lowbudget", "budget")]).toEqual([100, 85, 78, 70, 45]);
  expect(matchWord("Slack", "slk", true)).toBeGreaterThan(0);
  expect(matchWord("Slack", "slk")).toBe(0);
  expect(matchWord("Бюджет на год", "год")).toBe(78);
  expect(scoreItem(chat("a", "Quarterly budget"), "budget travel", NOW)).toBe(0);
  const web: SearchItem = { key: "url:x", group: "Tabs", title: "Docs", words: ["example.test/a/very/long/path"], target: { tab: "1" } };
  expect(scoreItem(web, "eap", NOW)).toBe(0);
  expect(scoreItem(web, "example", NOW)).toBeGreaterThan(0);
});

test("a recent one goes before an old one that fits as well, but not before one that fits better", () => {
  const old = chat("a", "Release notes"), fresh = chat("b", "Release plan!", { at: NOW }), exact = chat("c", "Release", { at: 1 });
  expect(titles([old, fresh, exact], "release")).toEqual([["Chats", "Release", "Release plan!", "Release notes"]]);
});

test("the list stays short, and the best match is the first row", () => {
  const many = (["Chats", "Work", "Tabs", "Clips"] as const).flatMap((group) => Array.from({ length: 20 }, (_, n): SearchItem => ({ key: `${group}:${n}`, group, title: `Some plan ${n}`, target: { tab: "1" } })));
  const sections = searchSections([...many, { key: "m", group: "Memory", title: "Plan", target: { tab: "1" } }], "plan", [], NOW);
  expect(sections[0]).toMatchObject({ title: "Memory", items: [{ title: "Plan" }] });
  expect(sections.every((section) => section.items.length <= PER_GROUP)).toBe(true);
  expect(sections.flatMap((section) => section.items)).toHaveLength(IN_ALL);
});

test("what helmd finds in messages comes last, once, and only for the text it was found for", () => {
  const items = mergeItems(BASE, [chat("a", "Budget"), chat("b", "Travel")], [], [], []);
  const hit = (id: string, title: string): SearchItem => chat(id, title, { detail: "we said the budget is fine", found: "budget", target: { place: { place: "chat", id, messageId: "m1" } } });
  const [section] = searchSections(items, "budget", [hit("a", "Budget"), hit("b", "Travel")], NOW);
  expect(section!.items.map((item) => item.target)).toEqual([{ place: { place: "chat", id: "a" } }, { place: { place: "chat", id: "b", messageId: "m1" } }]);
  expect(titles(items, "budgets", [chat("b", "Travel", { found: "budget" })])).toEqual([]);
});

test("a finished task that helmd finds and its own chat are one row", () => {
  const task: SearchItem = { key: "task:T", also: ["chat:c"], group: "Work", title: "Ship the budget", found: "budget", target: { place: { place: "board", id: "T" } } };
  expect(titles([chat("c", "HLM-1: Ship the budget")], "budget", [task])).toEqual([["Chats", "HLM-1: Ship the budget"]]);
  expect(titles([], "budget", [task, chat("c", "HLM-1: Ship the budget", { found: "budget" })])).toEqual([["Work", "Ship the budget"]]);
});

test("a long history is still searched between two key presses", () => {
  const helm = Array.from({ length: 5000 }, (_, n) => chat(String(n), `Conversation number ${n} about the release checklist`, { at: NOW - n * HOUR }));
  const tabs = Array.from({ length: 500 }, (_, n) => ({ id: String(n), title: `Page ${n}`, url: `https://site${n}.test/some/path/${n}`, at: n }));
  const items = mergeItems(BASE, helm, tabs, [], []);
  const times = ["r", "rel", "release ch", "zzz"].map((typed) => { const began = performance.now(); searchSections(items, typed, [], NOW); return performance.now() - began; });
  // It takes about 15 ms. The limit only catches something that got ten times slower, on a busy computer too.
  expect(Math.min(...times)).toBeLessThan(150);
});
