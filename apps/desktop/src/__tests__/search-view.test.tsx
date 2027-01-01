import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act } from "react";
import { SearchPanel } from "../components/SearchPanel";
import type { SearchItem } from "../lib/search-list";
import type { HelmSearchBridge } from "../lib/search-state";
import { installDom, type TestDom } from "./helpers/dom";

let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(() => dom.cleanup());
afterAll(() => dom.restore());

const chat = (id: string, title: string): SearchItem => ({ key: `chat:${id}`, group: "Chats", title, target: { place: { place: "chat", id } } });
async function panel(mac: boolean) {
  const hear: Record<string, (value?: any) => void> = {}, did: unknown[] = [], answers: ((items: SearchItem[]) => void)[] = [];
  const on = (name: string) => (run: (value: any) => void) => { hear[name] = run; };
  const bridge = { onOpen: on("open"), onMore: on("more"), onItems: on("items"), onClose: on("close"), find: () => new Promise((done) => { answers.push(done); }), choose: (target) => did.push(target), close: () => did.push("close") } as HelmSearchBridge;
  const { container } = await dom.mount(<SearchPanel bridge={bridge} mac={mac} />);
  const tell = (name: string, value?: unknown) => act(async () => hear[name]!(value));
  await tell("items", [chat("a", "Budget one"), chat("b", "Budget two")]);
  await tell("open", { base: "http://helm.localhost:1", dark: true, tabs: [{ id: "t1", title: "First page", url: "https://first.test/", at: 2 }, { id: "t2", title: "Second page", url: "https://second.test/", at: 1 }] });
  const field = container.querySelector("input")!;
  return {
    container, did, answers, tell, rows: () => [...container.querySelectorAll(".row .title")].map((row) => row.textContent), chosen: () => container.querySelector('[aria-selected="true"] .title')?.textContent,
    key: (key: string, more: object = {}) => act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more })); }),
    type: (text: string) => act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text); field.dispatchEvent(new Event("input", { bubbles: true })); }),
  };
}

test("arrows go round the list and Enter takes the chosen row; typing goes back to the best one", async () => {
  const view = await panel(false);
  expect(view.rows()).toEqual(["First page", "Second page"]);
  await view.key("ArrowUp"); expect(view.chosen()).toBe("Second page");
  await view.key("Enter"); expect(view.did).toEqual([{ tab: "t2" }]);
  await view.type("budget"); expect(view.chosen()).toBe("Budget one");
});

test("the key that opened it, still held down, does not close it; a second press does", async () => {
  for (const [mac, held] of [[true, { metaKey: true }], [false, { ctrlKey: true }]] as const) {
    const view = await panel(mac);
    await view.key("p", { ...held, repeat: true }); expect(view.did).toEqual([]);
    await view.key("p", held); expect(view.did).toEqual(["close"]);
  }
});

test("closing hides the panel before the key is let go, so the next press can say it repeats: Esc and a later Ctrl+P still close", async () => {
  const view = await panel(false);
  await view.key("Escape", { repeat: true }); expect(view.did).toEqual(["close"]);
  const real = Date.now; Date.now = () => real() + 1000;
  try { await view.key("p", { ctrlKey: true, repeat: true }); } finally { Date.now = real; }
  expect(view.did).toEqual(["close", "close"]);
});

test("a press beside the field leaves the keyboard in it", async () => {
  const view = await panel(false);
  for (const place of ["h2", ".row", "label svg"]) { const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true }); view.container.querySelector(place)!.dispatchEvent(press); expect(press.defaultPrevented).toBe(true); }
  const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true }); view.container.querySelector("input")!.dispatchEvent(press); expect(press.defaultPrevented).toBe(false);
});

test("on a Mac Ctrl+N and Ctrl+P are down and up", async () => {
  const view = await panel(true);
  await view.key("n", { ctrlKey: true }); expect(view.chosen()).toBe("Second page");
  await view.key("p", { ctrlKey: true }); expect(view.chosen()).toBe("First page");
  expect(view.did).toEqual([]);
});

test("closed, nothing of the browser's is left, and what comes late stays out", async () => {
  const view = await panel(false);
  await view.type("page"); await act(() => Bun.sleep(150));
  await view.tell("close");
  await view.tell("more", { bookmarks: [{ id: "b", title: "Late page", url: "https://late.test/" }], visits: [] });
  await act(async () => view.answers.forEach((answer) => answer([{ ...chat("c", "Late page"), found: "page" }])));
  await view.type("page");
  expect(view.rows()).toEqual([]);
  expect(view.container.innerHTML).not.toMatch(/First|Second|Late/);
});
