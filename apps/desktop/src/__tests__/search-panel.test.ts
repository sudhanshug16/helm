import { beforeEach, expect, mock, test } from "bun:test";
import { EVENTS, IPC } from "../../electron/channels";

mock.module("electron", () => ({ screen: {}, app: { getPath: () => "/tmp" }, BrowserWindow: class {} }));
const { placeOver, SearchPanel, SEARCH_WINDOW } = await import("../../electron/search-panel");

class Contents {
  sent: [string, unknown][] = []; hears = new Map<string, () => void>();
  once(name: string, run: () => void) { this.hears.set(name, run); }
  on(name: string, run: () => void) { this.hears.set(name, run); }
  send(channel: string, value?: unknown) { this.sent.push([channel, value]); }
}
class Win {
  webContents = new Contents(); hears = new Map<string, () => void>(); visible = false; gone = false; bounds: unknown;
  on(name: string, run: () => void) { this.hears.set(name, run); }
  isDestroyed() { return this.gone; }
  destroy() { this.gone = true; }
  setBounds(bounds: unknown) { this.bounds = bounds; }
  show() { this.visible = true; }
  focus() {}
  // As Electron does it: hiding the window that has the keyboard takes the keyboard from it.
  hide() { this.visible = false; this.hears.get("blur")?.(); }
}
const AREA = { x: 0, y: 25, width: 1440, height: 875 }, FRAME: [number, number, number, number] = [100, 50, 1200, 800];
const opening = { get sent() { return Date.now(); }, frame: FRAME, dark: false, tabs: [{ id: "t1", title: "Mine", url: "https://a.test/" }] };
let wins: Win[], chosen: unknown[], asked: unknown[], handlers: Map<string, (event: { sender: unknown }, value?: unknown) => unknown>, panel: InstanceType<typeof SearchPanel>;
let went: Promise<void> = Promise.resolve();
beforeEach(() => {
  went = Promise.resolve(); wins = []; chosen = []; asked = []; handlers = new Map();
  panel = new SearchPanel({ createWindow: () => { const win = new Win(); wins.push(win); return win as never; }, base: () => "http://helm.localhost:4242",
    ask: async (method, params) => { asked.push([method, params]); return ["items"]; }, choose: async (target) => { chosen.push(target); await went; }, area: () => AREA });
  const keep = (channel: string, run: never) => { handlers.set(channel, run); };
  panel.registerIpc({ handle: keep, on: keep } as never);
});
const loaded = (win = wins.at(-1)!) => win.webContents.hears.get("did-finish-load")!();
const sent = (channel: string) => wins.at(-1)!.webContents.sent.filter(([name]) => name === channel).map(([, value]) => value);
const mine = () => ({ sender: wins.at(-1)!.webContents });

test("one window, made ahead, opens over the browser and closes with the second press", async () => {
  void panel.warm(); loaded();
  expect(await panel.toggle(opening)).toEqual({ open: true });
  expect(wins[0]).toMatchObject({ visible: true, bounds: placeOver(FRAME, AREA) });
  expect(sent(EVENTS.searchOpen)).toEqual([{ base: "http://helm.localhost:4242", dark: false, tabs: opening.tabs }]);
  expect(await panel.toggle(opening)).toEqual({ open: false });
  expect(wins).toHaveLength(1);
  expect(wins[0]!.visible).toBe(false);
});

test("a press elsewhere closes it, and every closing tells the page once to forget the browser's tabs", async () => {
  void panel.warm(); loaded();
  for (const close of [() => wins[0]!.hears.get("blur")!(), () => panel.close(), () => handlers.get(IPC.searchClose)!(mine()), () => handlers.get(IPC.searchChoose)!(mine(), { action: "ask" })]) {
    const before = sent(EVENTS.searchClosed).length;
    await panel.toggle(opening); close();
    expect(wins[0]!.visible).toBe(false);
    expect(sent(EVENTS.searchClosed)).toHaveLength(before + 1);
  }
});

test("it goes to the chosen thing first and hides then, so the keyboard isn't given back to the old window after that", async () => {
  void panel.warm(); loaded(); await panel.toggle(opening);
  let there!: () => void; went = new Promise((done) => { there = done; });
  handlers.get(IPC.searchChoose)!(mine(), { tab: "t1" }); handlers.get(IPC.searchChoose)!(mine(), { tab: "t1" });
  await Bun.sleep(5); expect([chosen, wins[0]!.visible]).toEqual([[{ tab: "t1" }], true]);
  there(); await Bun.sleep(5); expect(wins[0]!.visible).toBe(false);
  // One that takes long doesn't keep it, and never closes the next one.
  went = new Promise(() => {}); await panel.toggle(opening); handlers.get(IPC.searchChoose)!(mine(), { tab: "t1" }); await Bun.sleep(450); expect(wins[0]!.visible).toBe(false);
  await panel.toggle(opening); handlers.get(IPC.searchChoose)!(mine(), { tab: "t1" }); panel.close(); await panel.toggle(opening); await Bun.sleep(450); expect(wins[0]!.visible).toBe(true);
});

test("bookmarks that come after it was closed are dropped", async () => {
  void panel.warm(); loaded(); await panel.toggle(opening);
  const more = { bookmarks: [{ id: "b1", title: "Mine", url: "https://a.test/" }], visits: [] };
  panel.more(more); panel.close(); panel.more(more);
  expect(sent(EVENTS.searchMore)).toEqual([more]);
});

test("two presses before the first window has loaded leave it closed", async () => {
  const first = panel.toggle(opening);
  expect(await panel.toggle(opening)).toEqual({ open: false });
  loaded();
  expect(await first).toEqual({ open: false });
  expect(wins[0]!.visible).toBe(false);
});

test("only the panel's own page can search or choose, only while it is open", async () => {
  void panel.warm(); loaded(); await panel.toggle(opening);
  const stranger = { sender: new Contents() };
  await expect(handlers.get(IPC.searchFind)!(stranger, "x") as Promise<unknown>).rejects.toThrow("Unauthorized");
  handlers.get(IPC.searchChoose)!(stranger, { tab: "t1" }); handlers.get(IPC.searchClose)!(stranger);
  expect(wins[0]!.visible).toBe(true);
  panel.close();
  handlers.get(IPC.searchChoose)!(mine(), { tab: "late" });
  expect(chosen).toEqual([]);
  await panel.toggle(opening); handlers.get(IPC.searchChoose)!(mine(), { bookmark: "b1" });
  expect(chosen).toEqual([{ bookmark: "b1" }]);
});

test("a call that was stuck for longer than the plugin waits opens nothing: the person has Print by then", async () => {
  void panel.warm(); loaded();
  expect(await panel.toggle({ ...opening, sent: Date.now() - 2000 })).toEqual({ open: false });
  expect(wins[0]!.visible).toBe(false);
  expect(await panel.toggle(opening)).toEqual({ open: true });
});

test("after its page crashed the next press gets a new window", async () => {
  void panel.warm(); loaded(); await panel.toggle(opening);
  wins[0]!.webContents.hears.get("render-process-gone")!();
  const again = panel.toggle(opening); loaded();
  expect(await again).toEqual({ open: true });
  expect(wins).toHaveLength(2);
});

test("it stays inside the display of the browser window", () => {
  const inside = (frame: [number, number, number, number] | undefined, area = AREA) => { const at = placeOver(frame, area); return at.x + 32 >= area.x && at.y + 32 >= area.y && at.x + at.width - 32 <= area.x + area.width && at.y + at.height - 32 <= area.y + area.height; };
  expect(placeOver(FRAME, AREA)).toEqual({ x: 380 - 32, y: 162 - 32, ...SEARCH_WINDOW });
  expect([inside(undefined), inside([1300, 700, 400, 300]), inside([-1500, 0, 1400, 900], { x: -1920, y: 0, width: 1920, height: 1080 })]).toEqual([true, true, true]);
});
