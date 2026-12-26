import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { newId, nowIso, PodBrowserTab, projectThreadId, type AgentId, type Project, type Thread, type ThreadId, type WebApp } from "@helm/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { resolvePlaceMeta } from "../components/TopPlacesBar";
import { SidebarDrawerTrigger } from "../components/SidebarDrawerTrigger";
import { Markdown } from "../components/ui";
import { dockBadgeCount } from "../lib/attention";
import type { AttachedChatsMap } from "../lib/attached-chats";
import { resolveSidebarWorkItems, type SidebarWorkState } from "../lib/work-sidebar";
import { useSidebarPrefs } from "../lib/sidebar-prefs";
import { useHelmStore } from "../store/useHelmStore";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

const { renderState } = storeHarness();
let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => { await dom.cleanup(); localStorage.clear(); useSidebarPrefs.setState({ collapsed: false }); });
afterAll(() => dom.restore());

const chat = (title: string, extra: Partial<Thread> = {}): Thread => ({
  id: newId("thread") as ThreadId, kind: "side_chat", roleId: newId("agent") as AgentId, title, status: "active",
  unreadCount: 0, autoArchiveOnTaskLand: false, createdAt: nowIso(), updatedAt: nowIso(), ...extra,
});
const work = (extra: Partial<SidebarWorkState>): SidebarWorkState => ({
  browserTabs: [], webApps: [], threads: [], openChatTabs: [], runs: [], secretRequests: [], attachedChats: {}, ...extra,
});
const attach = (key: string, thread: Thread, extra: object) =>
  ({ [key]: { targetKey: key, threadId: thread.id, threadIds: [thread.id], paneOpen: false, ...extra } }) as unknown as AttachedChatsMap;
const titles = (state: SidebarWorkState) => resolveSidebarWorkItems(state).chats.map((c) => c.title);

test("every unread chat the Dock counts has a sidebar row, though the owner never opened it", () => {
  const seen = chat("Seen");
  const threads = [seen, chat("Helm opened this", { unreadCount: 1 }), chat("Main", { kind: "role_main", unreadCount: 1 }), chat("Never opened, read"),
    chat("Worker", { unreadCount: 3, handoff: { originRunId: newId("run") as never, skill: "general", effort: "high" } }),
    chat("Archived", { unreadCount: 1, status: "archived" }), chat("Internal", { unreadCount: 1, kind: "system_internal" })];
  const state = work({ threads, openChatTabs: [seen.id], threadId: seen.id });
  expect(titles(state).sort()).toEqual(["Helm opened this", "Main", "Seen"]);
  expect(resolveSidebarWorkItems(state).hasUnread).toBe(true);
  expect(dockBadgeCount({ threads, webApps: [], appUnread: {}, appBadges: {}, secretRequests: [] })).toBe(2);
});

test("an unread chat attached to an open tab shows on the tab; attached to an app or a closed tab it gets a row", () => {
  const thread = chat("Attached", { unreadCount: 1 });
  const tab = PodBrowserTab.parse({ tabId: 7, url: "https://example.com", title: "Example" });
  const onTab = attach("tab:7", thread, { kind: "tab", tabId: 7 });
  const shown = resolveSidebarWorkItems(work({ threads: [thread], browserTabs: [tab], attachedChats: onTab }));
  expect(shown.chats).toEqual([]);
  expect(shown.hasUnread).toBe(true);
  expect(titles(work({ threads: [thread], attachedChats: onTab }))).toEqual(["Attached"]);
  const webApps = [{ id: "app_x" }] as WebApp[];
  const onApp = attach("app:app_x", thread, { kind: "app", appId: "app_x" });
  expect(titles(work({ threads: [thread], webApps, attachedChats: onApp }))).toEqual(["Attached"]);
  expect(titles(work({ threads: [{ ...thread, unreadCount: 0 }], webApps, attachedChats: onApp }))).toEqual([]);
});

test("a pinned project's own chat marks its tile; other chats in that project still get rows", () => {
  const project: Project = { id: newId("project"), slug: "core", name: "Core", description: "", color: "#38bdf8", createdAt: nowIso(), updatedAt: nowIso() };
  const own = chat("Core", { id: projectThreadId(project.id), projectId: project.id, unreadCount: 1 });
  const other = chat("Split off", { projectId: project.id, unreadCount: 1 });
  expect(titles(work({ threads: [own, other], pinnedProjectIds: new Set([project.id]) }))).toEqual(["Split off"]);
  renderState({ projects: [project], threads: [own, other] });
  expect(resolvePlaceMeta(`project:${project.id}`, useHelmStore.getState())?.hasDot).toBe(true);
  renderState({ projects: [project], threads: [other] });
  expect(resolvePlaceMeta(`project:${project.id}`, useHelmStore.getState())?.hasDot).toBe(false);
});

test("with the sidebar hidden, its button shows the unread dot", () => {
  useSidebarPrefs.setState({ collapsed: true });
  renderState({ threads: [chat("New", { unreadCount: 1 })] });
  expect(renderToStaticMarkup(<SidebarDrawerTrigger />)).toContain('aria-label="Unread"');
  renderState({ threads: [chat("Old")] });
  expect(renderToStaticMarkup(<SidebarDrawerTrigger />)).not.toContain('aria-label="Unread"');
});

test("removing an unread chat from the sidebar reads it, so it does not come straight back", async () => {
  const thread = chat("New", { unreadCount: 1 });
  const calls: string[] = [];
  useHelmStore.setState({ threads: [thread], call: (async (method: string) => { calls.push(method); return { ok: true }; }) as never });
  useHelmStore.getState().closeChatTab(thread.id);
  await Bun.sleep(0);
  expect(calls).toEqual(["threads.markRead"]);
  expect(useHelmStore.getState().threads[0]!.unreadCount).toBe(0);
});

test("a chat link in a message opens that chat", async () => {
  const thread = chat("Split off");
  const opened: string[] = [];
  useHelmStore.setState({ threads: [thread], openDeepLink: (url) => { opened.push(url); return true; } });
  const { container } = await dom.mount(<Markdown content={`Continue in [Split off](helm://chat/thread/${thread.id}).`} />);
  await click(container.querySelector("a")!);
  expect(opened).toEqual([`helm://chat/thread/${thread.id}`]);
});
