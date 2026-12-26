import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import type { PodBrowserTab, T3CodeWatch } from "@helm/protocol";
import { handleBrowserShortcut } from "../components/AppShell";
import { ChatPane } from "../components/ChatPane";
import { T3ThreadList } from "../components/T3Status";
import { chatPaneForTyping } from "../lib/chat-focus";
import { useDeveloperMode } from "../lib/dev-mode";
import { clearAllDrafts } from "../lib/drafts";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { button, click, field, installDom, type, type TestDom } from "./helpers/dom";

const initial: HelmState = { ...useHelmStore.getInitialState() };
let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => {
  await dom.cleanup();
  clearAllDrafts();
  useDeveloperMode.getState().resetForTests();
  useHelmStore.getState().bindNativeBrowser(undefined);
  useHelmStore.setState(initial, true);
});
afterAll(() => dom.restore());

/** Press a key on `target`; returns the event, to check the browser would still insert the character. */
async function key(target: Element, name: string, mods: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...mods });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}
const pane = (label: string, extra: { archived?: boolean; body?: ReactNode; emptyState?: ReactNode } = {}) =>
  <ChatPane placeholder={label} composerKey={label} send={async () => {}} {...extra} />;
const focused = () => document.activeElement;
const blur = () => (document.activeElement as HTMLElement | null)?.blur();

describe("chat click-to-focus", () => {
  const content = <div>
    <p data-text>Hello there</p><button><svg data-icon /></button><a href="#x" data-link>Link</a>
    <div role="button" tabIndex={0} data-row><span data-row-text>Tool call</span></div><details><summary data-summary>More</summary></details>
  </div>;

  test("empty space and plain text focus the composer, caret at the end of the draft", async () => {
    const { container } = await dom.mount(pane("Msg", { emptyState: content }));
    const composer = field(container, "Msg") as HTMLTextAreaElement;
    await type(composer, "half a thought");
    composer.setSelectionRange(0, 0);
    blur();
    await click(container.querySelector<HTMLElement>("[data-chat-pane]")!);
    expect(focused()).toBe(composer);
    expect(composer.selectionStart).toBe("half a thought".length);
    blur();
    await click(container.querySelector<HTMLElement>("[data-text]")!);
    expect(focused()).toBe(composer);
  });

  test("clicking empty space inside the composer focuses the textarea, while clicking pinned running banners does not", async () => {
    const tid = "thr_01FOCUSCOMPOSER000000000" as Parameters<typeof ChatPane>[0]["threadId"];
    useHelmStore.setState({
      runs: [{ id: "run_focus", threadId: tid!, status: "running", summary: "Working…", startedAt: new Date().toISOString() } as never],
    });
    const { container } = await dom.mount(<ChatPane threadId={tid} placeholder="Msg" composerKey="focus-test" send={async () => {}} />);
    const composer = field(container, "Msg") as HTMLTextAreaElement;
    await type(composer, "draft text");
    composer.setSelectionRange(2, 2);

    // Clicking empty footer area inside <form data-composer> focuses the textarea with caret at end.
    blur();
    const footer = container.querySelector<HTMLElement>("[data-composer] footer")!;
    await click(footer);
    expect(focused()).toBe(composer);
    expect(composer.selectionStart).toBe("draft text".length);

    // Clicking the shortcut hint text inside the composer footer also focuses the textarea.
    blur();
    const hintSpan = container.querySelector<HTMLElement>("[data-composer] footer span")!;
    await click(hintSpan);
    expect(focused()).toBe(composer);

    // Clicking inside the pinned running-agent banner stack does NOT steal focus to the composer.
    blur();
    const pinnedStack = container.querySelector<HTMLElement>("[data-composer-banner-stack]")!;
    expect(pinnedStack).toBeTruthy();
    await click(pinnedStack);
    expect(focused()).not.toBe(composer);
  });

  test("buttons (and their icons), links, role=button rows and summaries keep the click", async () => {
    const { container } = await dom.mount(pane("Msg", { emptyState: content }));
    for (const selector of ["button", "[data-icon]", "[data-link]", "[data-row-text]", "[data-summary]"]) {
      blur();
      await act(async () => { container.querySelector(selector)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
      expect([selector, focused() === field(container, "Msg")]).toEqual([selector, false]);
    }
  });

  test("selecting text and archived chats leave focus alone", async () => {
    const { container, rerender } = await dom.mount(pane("Msg", { emptyState: content }));
    const text = container.querySelector<HTMLElement>("[data-text]")!;
    window.getSelection()!.selectAllChildren(text);
    expect(window.getSelection()!.toString()).toBe("Hello there");
    await click(text);
    expect(focused()).not.toBe(field(container, "Msg"));
    window.getSelection()!.removeAllRanges();
    await rerender(pane("Msg", { emptyState: content, archived: true }));
    await click(text);
    expect(focused()).not.toBe(field(container, "Msg"));
  });
});

describe("chat type-to-focus", () => {
  test("a printable key focuses the composer and is left for the browser to insert", async () => {
    const { container } = await dom.mount(<>{pane("Msg")}<button>Elsewhere</button></>);
    const composer = field(container, "Msg") as HTMLTextAreaElement;
    await type(composer, "so ");
    // `c` and `/` are shortcuts on other screens.
    for (const name of ["h", "H", "c", "j", "k", "/", "7", "[", " "]) {
      blur();
      const event = await key(document.body, name);
      expect([name, focused() === composer, event.defaultPrevented]).toEqual([name, true, false]);
      expect(composer.selectionStart).toBe(3);
    }
    button(container, "Elsewhere").focus();
    await key(button(container, "Elsewhere"), "h");
    expect(focused()).toBe(composer);
  });

  test("works from the Activity pane too", async () => {
    const { container } = await dom.mount(pane("Msg", { body: <p>Activity</p> }));
    await key(document.body, "h");
    expect(focused()).toBe(field(container, "Msg"));
  });

  test("shortcuts, non-printable keys and Space on a focused button are untouched", async () => {
    const { container } = await dom.mount(<>{pane("Msg")}<button>Elsewhere</button></>);
    const elsewhere = button(container, "Elsewhere");
    elsewhere.focus();
    for (const mods of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) await key(elsewhere, "c", mods);
    for (const name of ["Escape", "Tab", "Enter", "ArrowUp", "Backspace", "F5", "Dead", " "]) await key(elsewhere, name);
    await key(elsewhere, "h", { isComposing: true });
    expect(focused()).toBe(elsewhere);
  });

  test("typing in another field, or with a dialog or overlay open, stays there", async () => {
    const { container } = await dom.mount(<>{pane("Msg")}<input aria-label="Search chats" /><dialog /></>);
    const search = field(container, "Search chats");
    search.focus();
    await key(search, "h");
    expect(focused()).toBe(search);
    blur();
    useHelmStore.setState({ overlayModalCount: 1 });
    await key(document.body, "h");
    useHelmStore.setState({ overlayModalCount: 0 });
    container.querySelector("dialog")!.setAttribute("open", "");
    await key(document.body, "h");
    expect(focused()).not.toBe(field(container, "Msg"));
  });

  test("an archived chat takes no typing, so global shortcuts still work there", async () => {
    await dom.mount(pane("Msg", { archived: true }));
    expect(chatPaneForTyping(new KeyboardEvent("keydown", { key: "c" }))).toBeUndefined();
  });

  test("an open task sheet takes the typing over the chat behind it, and keeps [ and ]", async () => {
    const { container } = await dom.mount(<>
      <div data-task-sheet="t1">{pane("Sheet")}</div>{pane("Behind")}<div hidden>{pane("Hidden")}</div>
    </>);
    await key(document.body, "h");
    expect(focused()).toBe(field(container, "Sheet"));
    blur();
    await key(document.body, "[");
    await key(document.body, "]");
    expect(focused()).toBe(document.body);
    await dom.cleanup();

    const visible = await dom.mount(<>{pane("Shown")}<div hidden>{pane("Hidden")}</div></>);
    await key(document.body, "h");
    expect(focused()).toBe(field(visible.container, "Shown"));
  });
});

describe("closing Browser tabs quickly", () => {
  const tab = (tabId: number, appId?: string) => ({ tabId, url: `https://site${tabId}.test/`, title: `Site ${tabId}`, active: false, pinned: false, loading: false,
    ...(appId && { appId }) }) as unknown as PodBrowserTab;

  /** A native browser whose closes finish only when the test says so. Snapshots are taken at settle time or passed in. */
  function native(ids: number[], appId?: string) {
    let open = ids.map((id) => tab(id, appId));
    const calls: number[] = [];
    const pending = new Map<number, { settle: (tabs?: PodBrowserTab[]) => void; fail: (error: Error) => void }>();
    let push: (tabs: PodBrowserTab[]) => void = () => {};
    const api = {
      onTabsChanged: (listener: typeof push) => { push = listener; return () => {}; },
      listTabs: async () => open,
      closeTab: (tabId: number) => {
        calls.push(tabId);
        return new Promise((resolve, reject) => pending.set(tabId, {
          settle: (tabs) => { open = open.filter((item) => item.tabId !== tabId); resolve({ tabs: tabs ?? open }); }, fail: reject,
        }));
      },
      updateTab: async ({ tabId }: { tabId: number }) => ({ tab: open.find((item) => item.tabId === tabId), tabs: open }),
    };
    useHelmStore.setState({ mode: "live", section: appId ? "app" : "browser", browserTabs: open, activeBrowserTabId: appId ? undefined : ids[0],
      ...(appId && { activeAppId: appId, activeAppTabs: { [appId]: ids[0]! } }), nativeBrowser: api as unknown as HelmState["nativeBrowser"] });
    return { api, calls, pending, push: (tabs: PodBrowserTab[]) => push(tabs) };
  }
  const shown = () => useHelmStore.getState().browserTabs.map((item) => item.tabId);
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  test("ten ⌘W in a row close ten different tabs without waiting for the browser", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => i + 1);
    const n = native(ids);
    for (const id of ids) {
      expect(useHelmStore.getState().activeBrowserTabId).toBe(id);
      expect(handleBrowserShortcut("w", useHelmStore.getState())).toBe(true);
    }
    expect(n.calls).toEqual(ids);
    expect(shown()).toEqual([]);
    expect(useHelmStore.getState().activeBrowserTabId).toBeUndefined();
    for (const id of ids) {
      n.pending.get(id)!.settle(); // each snapshot still lists the tabs closing after it
      await flush();
      expect(shown()).toEqual([]);
    }
  });

  test("closing the same tab twice sends one close", async () => {
    const n = native([1, 2]);
    const first = useHelmStore.getState().closeBrowserTab(1);
    await useHelmStore.getState().closeBrowserTab(1);
    expect(n.calls).toEqual([1]);
    n.pending.get(1)!.settle();
    await first;
    expect(shown()).toEqual([2]);
  });

  test("late snapshots, pushes and updates never bring back a closing tab", async () => {
    const n = native([1, 2, 3]);
    useHelmStore.getState().bindNativeBrowser(n.api as never);
    await flush();
    const { closeBrowserTab, updateBrowserTab, receiveBrowserTab } = useHelmStore.getState();
    const closes = [closeBrowserTab(1), closeBrowserTab(2)];
    n.push([tab(1), tab(2), tab(3)]);
    expect(shown()).toEqual([3]);
    await updateBrowserTab({ tabId: 3, active: true });
    receiveBrowserTab(tab(2));
    expect(shown()).toEqual([3]);
    // Replies out of order: tab 1's older snapshot arrives last and still lists tab 2.
    n.pending.get(2)!.settle([tab(1), tab(3)]);
    await flush();
    n.pending.get(1)!.settle([tab(2), tab(3)]);
    await Promise.all(closes);
    expect(shown()).toEqual([3]);
    // Nothing is closing any more: snapshots are taken as they are.
    n.push([tab(3), tab(4)]);
    expect(shown()).toEqual([3, 4]);
  });

  test("a failed close puts the tab back, on screen only if the user stayed", async () => {
    const n = native([1, 2, 3]);
    useHelmStore.setState({ activeBrowserTabId: 2 });
    const failing = useHelmStore.getState().closeBrowserTab(2);
    expect(useHelmStore.getState().activeBrowserTabId).toBe(3);
    n.pending.get(2)!.fail(new Error("nope"));
    await expect(failing).rejects.toThrow("nope");
    expect(shown()).toEqual([1, 2, 3]);
    expect(useHelmStore.getState().activeBrowserTabId).toBe(2);

    const again = useHelmStore.getState().closeBrowserTab(2);
    useHelmStore.setState({ activeBrowserTabId: 1 });
    n.pending.get(2)!.fail(new Error("nope"));
    await expect(again).rejects.toThrow("nope");
    expect(shown()).toEqual([1, 2, 3]);
    expect(useHelmStore.getState().activeBrowserTabId).toBe(1);
  });

  test("a Web App's sub-tabs advance right away too", async () => {
    const n = native([1, 2, 3], "app_slack");
    handleBrowserShortcut("w", useHelmStore.getState());
    handleBrowserShortcut("w", useHelmStore.getState());
    expect(n.calls).toEqual([1, 2]);
    expect(useHelmStore.getState().activeAppTabs).toEqual({ app_slack: 3 });
    expect(shown()).toEqual([3]);
    for (const id of [1, 2]) n.pending.get(id)!.settle();
    await flush();
  });
});

describe("compact T3 thread list", () => {
  const watch = (id: string, status: T3CodeWatch["status"], t3Status: string = status) => ({
    id, serverName: "t3code", t3ThreadId: id, title: id, helmThreadId: "thr", status, t3Status, createdAt: "2026-12-22T10:00:00.000Z", updatedAt: "2026-12-22T10:00:00.000Z",
  }) as unknown as T3CodeWatch;
  const watches = [watch("run-a", "watching", "running"), watch("run-b", "watching", "running"), watch("run-c", "watching", "running"),
    watch("asks", "completed", "waiting_input"), ...["d1", "d2", "d3", "d4"].map((id) => watch(id, "completed"))];
  const names = (root: Element) => [...root.querySelectorAll("[data-task-t3-thread]")].map((item) => item.querySelector(".truncate")!.textContent);

  test("shows every active thread and two settled ones until expanded", async () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const { container } = await dom.mount(<T3ThreadList compact watches={watches} />);
    expect(names(container)).toEqual(["run-a", "run-b", "run-c", "asks", "d1", "d2"]);
    await click(button(container, "Show 2 more"));
    expect(names(container)).toHaveLength(8);
    await click(button(container, "Show fewer"));
    expect(names(container)).toHaveLength(6);
  });

  test("no toggle when nothing is hidden, nor in the full list", async () => {
    useDeveloperMode.getState().setDeveloperMode(true);
    const few = await dom.mount(<T3ThreadList compact watches={watches.slice(0, 6)} />);
    expect(few.container.querySelector("[data-t3-threads-toggle]")).toBeNull();
    const full = await dom.mount(<T3ThreadList watches={watches} />);
    expect(names(full.container)).toHaveLength(8);
    expect(full.container.querySelector("[data-t3-threads-toggle]")).toBeNull();
  });
});
