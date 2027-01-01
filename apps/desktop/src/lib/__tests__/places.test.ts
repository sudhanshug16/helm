import { afterEach, beforeEach, expect, test } from "bun:test";
import type { TaskId, ThreadId } from "@helm/protocol";
import { shownPlace } from "../browser-tab";
import { parsePlaceHash, placeUrl, type HelmPlace } from "../places-url";
import { parsePopoutKey } from "../popout";
import { opensOwnTab, useHelmStore, type HelmState } from "../../store/useHelmStore";

const base = "http://helm.localhost:4242";
const at = `${base}/app/?popout=section:`;

test("every place has an address that leads back to it", () => {
  const all: [HelmPlace, string][] = [
    [{ place: "chat", id: "thr_1" }, "agents&bare=1#thread=thr_1"],
    [{ place: "chat", id: "thr_1", messageId: "msg_1" }, "agents&bare=1#thread=thr_1&message=msg_1"],
    [{ place: "new-chat" }, "agents&bare=1#new"],
    [{ place: "chats" }, "agents&bare=1#history"],
    [{ place: "board" }, "board&bare=1"],
    [{ place: "board", id: "tsk_1" }, "board&bare=1#task=tsk_1"],
    [{ place: "apps" }, "apps&bare=1"],
    [{ place: "apps", id: "app_1", pageId: "pg_1" }, "apps&bare=1#app=app_1&page=pg_1"],
    [{ place: "automations" }, "apps&bare=1#automations"],
    [{ place: "schedules" }, "apps&bare=1#schedules"],
    [{ place: "schedules", id: "trg_1" }, "apps&bare=1#schedules=trg_1"],
    [{ place: "scripted", id: "daily" }, "apps&bare=1#scripted=daily"],
    [{ place: "clips", id: "clip_1" }, "clips&bare=1#clip=clip_1"],
    [{ place: "memory" }, "memory&bare=1"],
    [{ place: "settings", tab: "secrets" }, "settings&bare=1#tab=secrets"],
    [{ place: "settings", tab: "hub", join: "https://h.test/join#tok_1" }, "settings&bare=1#tab=hub&join=https%3A%2F%2Fh.test%2Fjoin%23tok_1"],
  ];
  for (const [place, url] of all) {
    expect(placeUrl(`${base}/`, place)).toBe(at + url);
    const [, section, hash = ""] = /section:(\w+)&bare=1(#.*)?$/.exec(url.startsWith("section") ? url : `section:${url}`)!;
    expect(parsePlaceHash(section!, hash)).toEqual(place);
  }
  expect(placeUrl(base, { place: "board", id: "a b&bare=0#x" })).toBe(`${at}board&bare=1#task=a%20b%26bare%3D0%23x`);
});

test("a page names what it shows", () => {
  const state = { settingsTab: "general", appsMode: "apps" } as HelmState;
  expect(shownPlace("settings", state)).toEqual({ place: "settings" });
  expect(shownPlace("settings", { ...state, settingsTab: "hub" })).toEqual({ place: "settings", tab: "hub" });
  expect(shownPlace("board", { ...state, taskId: "tsk_1" as TaskId })).toEqual({ place: "board", id: "tsk_1" });
  const viewDetail = { section: "apps" as const, entityId: "app_1" };
  expect(shownPlace("apps", { ...state, viewDetail })).toEqual({ place: "apps", id: "app_1" });
  expect(shownPlace("apps", { ...state, appsMode: "automations", viewDetail })).toEqual({ place: "automations" });
  expect(shownPlace("apps", { ...state, appsMode: "schedules", viewDetail })).toEqual({ place: "schedules" });
  expect(shownPlace("clips", { ...state, viewDetail })).toEqual({ place: "clips" });
});

const chat = (id: string, more = {}) => ({ id, title: id, kind: "side_chat", status: "active", unreadCount: 0, updatedAt: "", ...more });
const threads = [chat("a"), chat("b"), chat("inner", { handoff: {}, parentThreadId: "a" }), chat("t", { kind: "task_thread", taskId: "tsk_1" })] as unknown as HelmState["threads"];

test("another chat gets its own tab; a hand-off and a fresh chat stay", () => {
  const own = (from: string | undefined, to: string, chatDraft = false) => opensOwnTab({ threads, threadId: from as ThreadId, chatDraft }, to as ThreadId);
  expect(own("a", "b")).toBe(true);
  expect(own("a", "a")).toBe(false);
  expect(own("a", "inner")).toBe(false);
  expect(own("inner", "a")).toBe(false);
  expect(own("inner", "b")).toBe(true);
  expect(own("a", "b", true)).toBe(false);
  expect(own(undefined, "b")).toBe(false);
});

/* A page in a browser tab, with and without the plugin. */
const real = { window: globalThis.window, initial: useHelmStore.getState() };
let asked: string[], opened: string[], plugin: boolean;
const page = (section: string, bare = true, more: Partial<HelmState> = {}) => {
  const listeners = new Set<(event: unknown) => void>();
  const window = {
    location: { origin: base, search: `?popout=section:${section}${bare ? "&bare=1" : ""}`, hash: "" },
    addEventListener: (_: string, listen: (event: unknown) => void) => listeners.add(listen),
    removeEventListener: (_: string, listen: (event: unknown) => void) => listeners.delete(listen),
    postMessage(data: { helmOpen?: string }) {
      if (!data.helmOpen) return;
      asked.push(data.helmOpen);
      if (plugin) queueMicrotask(() => { for (const listen of [...listeners]) listen({ source: window, origin: base, data: { helmOpened: data.helmOpen, ok: true } }); });
    },
    open: (url: string) => { opened.push(url); return {}; },
  };
  (globalThis as { window: unknown }).window = window;
  useHelmStore.setState({ threads, popoutTarget: parsePopoutKey(`section:${section}`), section: section as HelmState["section"], mode: "live", threadId: undefined, taskId: undefined, chatDraft: false, chatHistoryOpen: false, notices: [], ...more });
};
beforeEach(() => { asked = []; opened = []; plugin = true; });
afterEach(() => { (globalThis as { window: unknown }).window = real.window; useHelmStore.setState(real.initial, true); });
const store = () => useHelmStore.getState();

test("what belongs to another place opens there, and this page stays", async () => {
  page("board", true, { taskId: "tsk_0" as TaskId });
  store().openThread("a" as ThreadId);
  store().openStudioApp("app_1", "pg_1");
  store().openAutomation("daily", "headless");
  store().openSettings("hub");
  store().navigate("agents");
  expect(asked).toEqual(["agents&bare=1#thread=a", "apps&bare=1#app=app_1&page=pg_1", "apps&bare=1#automations=daily", "settings&bare=1#tab=hub", "agents&bare=1#new"].map((path) => at + path));
  expect(store()).toMatchObject({ section: "board", taskId: "tsk_0", threadId: undefined, settingsTab: "general" });
  await Bun.sleep(450);
  expect(opened).toEqual([]);
  store().openTask("tsk_1" as TaskId);
  expect(asked).toHaveLength(5);
  expect(store().taskId).toBe("tsk_1" as TaskId);
});

test("a new chat asked for in an App opens beside it", () => {
  page("apps");
  store().startNewChat();
  expect(asked).toEqual([`${at}agents&bare=1#new`]);
  expect(store()).toMatchObject({ section: "apps", chatDraft: false });
});

test("without the plugin the browser opens the address", async () => {
  plugin = false;
  page("settings");
  store().openTask("tsk_1" as TaskId);
  store().openSettings("secrets");
  await Bun.sleep(450);
  expect(opened).toEqual([`${at}board&bare=1#task=tsk_1`]);
  expect(store().settingsTab).toBe("secrets");
});

test("helm:// links in a chat go to their place", () => {
  page("agents", true, { threadId: "a" as ThreadId });
  for (const link of ["thread/b", "thread/t", "studio/app_1", "thread/a", "thread/gone"]) store().openDeepLink(`helm://chat/${link}`);
  expect(asked).toEqual([`${at}agents&bare=1#thread=b`, `${at}board&bare=1#task=tsk_1`, `${at}apps&bare=1#app=app_1`]);
  expect(store().threadId).toBe("a" as ThreadId);
  expect(store().notices).toHaveLength(1);
});

test("the list of all chats keeps its page when a chat is opened from it", () => {
  page("agents", true, { chatHistoryOpen: true, threadId: "a" as ThreadId });
  store().openThread("a" as ThreadId);
  expect(asked).toEqual([`${at}agents&bare=1#thread=a`]);
  expect(store().chatHistoryOpen).toBe(true);
});

test("a message found by the search opens its chat at that message", () => {
  page("agents", true, { chatHistoryOpen: true });
  store().openThread("b" as ThreadId, "msg_1" as HelmState["messageId"]);
  expect(asked).toEqual([`${at}agents&bare=1#thread=b&message=msg_1`]);
  // The tab that opened there shows the chat itself.
  page("agents");
  store().openThread("b" as ThreadId, "msg_1" as HelmState["messageId"], { forceStandalone: true });
  expect(asked).toHaveLength(1);
  expect(store()).toMatchObject({ threadId: "b", messageId: "msg_1" });
});

test("an Automation, a Scripted App and a clip open on the page that lists them", () => {
  page("apps");
  store().openAutomation("deploy-dashboard", "ui");
  expect(store()).toMatchObject({ section: "apps", appsMode: "scripted", entityLink: { kind: "automation", id: "deploy-dashboard" } });
  store().openAutomation("nightly-digest", "headless");
  expect(store()).toMatchObject({ section: "apps", appsMode: "automations", entityLink: { kind: "automation", id: "nightly-digest" } });
  page("clips");
  store().openClip("clp_1");
  expect(store()).toMatchObject({ section: "clips", entityLink: { kind: "clip", id: "clp_1" } });
  expect(asked).toEqual([]);
});

test("a window that is not a browser tab moves inside itself as before", () => {
  page("agents", false);
  store().openTask("tsk_1" as TaskId);
  store().openThread("b" as ThreadId);
  expect(asked).toEqual([]);
  expect(store()).toMatchObject({ section: "agents", threadId: "b", taskId: "tsk_1" });
});
