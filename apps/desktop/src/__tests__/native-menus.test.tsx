import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { newId, nowIso, type AgentId, type Thread, type ThreadId, type WebApp } from "@helm/protocol";
import type { BrowserWindow } from "electron";
import { act } from "react";
import { TopPlacesBar } from "../components/TopPlacesBar";
import { WorkSidebarContent } from "../components/WorkSidebar";
import type { DesktopMenuInput } from "../lib/desktop-bridge";
import { emptyPinnedPlacesState } from "../lib/places";
import { useHelmStore } from "../store/useHelmStore";
import { installDom, type TestDom } from "./helpers/dom";
import { installMockElectron, mockMenuPopups } from "./mock-electron";

installMockElectron();

let dom: TestDom;
let shown: DesktopMenuInput[];
let pick: string | null;
beforeAll(async () => { dom = await installDom(); });
beforeEach(() => {
  shown = [];
  pick = null;
  window.helmDesktop = { platform: "darwin", showMenu: async (input: DesktopMenuInput) => { shown.push(input); return pick; } } as never;
});
afterEach(async () => { await dom.cleanup(); delete window.helmDesktop; localStorage.clear(); });
afterAll(() => dom.restore());

const rightClick = (node: Element) => act(async () => {
  node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 20 }));
});
const labels = () => shown[0]!.items.map((item) => ("label" in item ? item.label : "-"));

test("right-clicking a top tab opens the OS menu, and Remove from top bar removes it", async () => {
  const app: WebApp = { id: "app_slack", name: "Slack", url: "https://app.slack.com/", order: 0, createdAt: nowIso() };
  useHelmStore.setState({ mode: "live", webApps: [app], projects: [], threads: [], pinnedPlaces: emptyPinnedPlacesState() });
  const { container } = await dom.mount(<TopPlacesBar showMacTrafficLights onOpenPalette={() => {}} onJumpWaiting={() => {}} />);
  const tile = () => container.querySelector('[data-place-tile="app:app_slack"]');
  await rightClick(tile()!);
  expect(labels()).toContain("Remove from top bar");
  expect(shown[0]).toMatchObject({ x: 120, y: 20 });
  expect(container.querySelector("[role=menu]")).toBeNull();
  expect(tile()).toBeTruthy(); // dismissed

  pick = "unpin";
  await rightClick(tile()!);
  expect(tile()).toBeNull();
});

test("right-clicking a chat row opens the OS menu with the actions that apply", async () => {
  const thread: Thread = {
    id: newId("thread") as ThreadId, kind: "side_chat", roleId: newId("agent") as AgentId, title: "New reply", status: "active",
    unreadCount: 1, autoArchiveOnTaskLand: false, createdAt: nowIso(), updatedAt: nowIso(),
  };
  useHelmStore.setState({ mode: "live", webApps: [], threads: [thread], browserTabs: [], openChatTabs: [], sidebarWorkOrder: [], sidebarWorkFilter: "all" });
  const { container } = await dom.mount(<WorkSidebarContent mode="docked" />);
  await rightClick(container.querySelector(`[data-sidebar-chat-row="${thread.id}"]`)!);
  expect(labels()).toEqual(["Open in split view", "Pin to top bar", "Move to top", "Mark as read", "Archive chat", "Remove from sidebar"]);
});

test("the OS menu answers with the picked item even when macOS reports the close first, else null", async () => {
  const { popUpMenu } = await import("../../electron/native-menu");
  const show = () => {
    const answer = popUpMenu({} as BrowserWindow, { items: [{ id: "a", label: "A" }, { type: "separator" }], x: 1.4, y: 2.6 });
    return { answer, popup: mockMenuPopups.at(-1)! };
  };
  const picked = show();
  expect(picked.popup.options).toMatchObject({ x: 1, y: 3 });
  (picked.popup.options!.callback as () => void)();
  (picked.popup.template[0]!.click as () => void)();
  expect(await picked.answer).toBe("a");
  const dismissed = show();
  (dismissed.popup.options!.callback as () => void)();
  expect(await dismissed.answer).toBeNull();
});
