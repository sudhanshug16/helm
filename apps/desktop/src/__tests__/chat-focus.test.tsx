import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import type { T3CodeWatch } from "@helm/protocol";
import { ChatSurface } from "../components/chat";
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
  <ChatSurface placeholder={label} composerKey={label} send={async () => {}} {...extra} />;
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
    const tid = "thr_01FOCUSCOMPOSER000000000" as Parameters<typeof ChatSurface>[0]["threadId"];
    useHelmStore.setState({
      runs: [{ id: "run_focus", threadId: tid!, status: "running", summary: "Working…", startedAt: new Date().toISOString() } as never],
    });
    const { container } = await dom.mount(<ChatSurface threadId={tid} placeholder="Msg" composerKey="focus-test" send={async () => {}} />);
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
