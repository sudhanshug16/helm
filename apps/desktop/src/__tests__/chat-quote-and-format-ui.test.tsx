import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type Thread, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { ChatPane, composerDraftKey } from "../components/ChatPane";
import { extractTranscriptSelection, ThreadMessages } from "../components/ThreadMessages";
import { Composer, composerFormatShortcut } from "../components/ui";
import { addQuoteDraft, clearAllQuoteDrafts, clearQuoteDrafts, getQuoteDrafts, moveQuoteDrafts, QUOTE_STORAGE_PREFIX, removeQuoteDraft } from "../lib/composer-quotes";
import { clearAllDrafts, getDraft } from "../lib/drafts";
import { navDoubleTap } from "../lib/nav-scope";
import { isMac } from "../lib/presentation";
import { useHelmStore, type HelmState } from "../store/useHelmStore";
import { sendChatMessage } from "../views/AgentsView";
import { button, click, field, installDom, press, type, type TestDom } from "./helpers/dom";

const initial: HelmState = { ...useHelmStore.getInitialState() };
let dom: TestDom;
let calls: { method: string; params: any }[] = [];
let onSend: () => Promise<void>;

const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const thread: Thread = {
  id: newId("thread") as ThreadId, roleId: role.id, title: "Chat", kind: "side_chat", status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
};
const message = (id: string, authorType: ThreadMessage["authorType"], content: string, at: number, authorName = "Helm"): ThreadMessage => ({
  id: id as ThreadMessage["id"], threadId: thread.id, authorType, authorId: authorType === "agent" ? role.id : authorType, authorName, content, attachments: [], toolCalls: [],
  createdAt: new Date(Date.UTC(2026, 11, 22, 9, at)).toISOString(),
});
const messages = [
  message("msg_owner", "owner", "Ship it today?", 1, "Owner"),
  message("msg_agent", "agent", "Check staging first.\n\nThen deploy.", 2),
  message("msg_team", "team_member", "I can review", 3, "Asha"),
];

beforeAll(async () => { dom = await installDom(); });
beforeEach(() => {
  calls = [];
  onSend = async () => {};
  const call = async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "threads.message") throw new Error("offline");
    if (method !== "threads.send") return new Promise(() => {});
    await onSend();
    return { message: { ...message(newId("message"), "owner", params.content, 9), threadId: params.threadId } };
  };
  useHelmStore.setState({
    call: call as unknown as HelmState["call"], callSystem: call as unknown as HelmState["callSystem"], roles: [role], threads: [thread], messages: { [thread.id]: messages },
  });
});
afterEach(async () => {
  await dom.cleanup();
  window.getSelection()?.removeAllRanges();
  clearAllQuoteDrafts();
  clearAllDrafts();
  sessionStorage.clear();
  localStorage.clear();
  navDoubleTap.useClock();
  useHelmStore.setState(initial, true);
});
afterAll(() => dom.restore());

const KEY = composerDraftKey(thread.id)!;
const sent = () => calls.filter((c) => c.method === "threads.send").map((c) => c.params.content);
const pane = (extra: Partial<Parameters<typeof ChatPane>[0]> = {}) => <ChatPane threadId={thread.id} role={role}
  send={(content, opts) => sendChatMessage(useHelmStore.getState().call, thread.id, content, opts)} {...extra} />;
const input = (root: ParentNode) => field(root, "Message Helm…") as HTMLTextAreaElement;
const popover = (root: ParentNode) => root.querySelector<HTMLElement>("[data-quote-popover]");
const cards = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>("[data-composer-quote]")].map((card) => card.textContent);
const text = (root: ParentNode, id: string, nth = 0) => root.querySelectorAll(`#${id} .markdown p`)[nth]!.firstChild!;
const fire = (node: EventTarget, event: Event) => act(async () => { node.dispatchEvent(event); });
const selectionChanged = () => fire(document, new Event("selectionchange"));
async function select(from: Node, start: number, to: Node, end: number) {
  const range = document.createRange();
  range.setStart(from, start);
  range.setEnd(to, end);
  await act(async () => {
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
  });
  await selectionChanged();
}
/** A composer shortcut, with the platform's modifier. */
async function combo(node: Element, key: string, extra: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, [isMac ? "metaKey" : "ctrlKey"]: true, ...extra });
  await fire(node, event);
  return event;
}
async function key(node: Element, name: string, extra: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...extra });
  await fire(node, event);
  return event;
}
async function paste(node: Element, plain: string, files: File[] = []) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })), files, getData: (kind: string) => (kind === "text/plain" ? plain : "") },
  });
  await fire(node, event);
  return event;
}
/** Set the text and select `word` in it (or put the caret at the end). */
async function write(node: HTMLTextAreaElement, value: string, word?: string) {
  await type(node, value);
  const start = word === undefined ? value.length : value.indexOf(word);
  node.setSelectionRange(start, start + (word?.length ?? 0));
}
const selected = (node: HTMLTextAreaElement) => node.value.slice(node.selectionStart, node.selectionEnd);

describe("quoting selected chat text", () => {
  test("selecting text offers Quote, which adds a card and focuses the composer", async () => {
    const { container } = await dom.mount(pane());
    expect(popover(container)).toBeNull();
    const node = text(container, "msg_agent");
    await select(node, 0, node, 19);
    expect(popover(container)?.textContent?.trim()).toBe("Quote");

    // Pressing the button must not clear the selection before the click arrives.
    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await fire(button(popover(container)!, "Quote"), mousedown);
    expect(mousedown.defaultPrevented).toBe(true);
    await click(button(popover(container)!, "Quote"));
    expect(popover(container)).toBeNull();
    expect(window.getSelection()!.toString()).toBe("");
    expect(cards(container)).toEqual(["1HelmCheck staging first"]);
    expect(getQuoteDrafts(KEY)).toMatchObject([{ text: "Check staging first", author: "Helm", messageId: "msg_agent" }]);
    expect(document.activeElement).toBe(input(container));
  });

  test("waits for the mouse to be released, also outside the transcript", async () => {
    const { container } = await dom.mount(pane());
    const node = text(container, "msg_agent");
    await fire(node.parentElement!, new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    await select(node, 0, node, 5);
    expect(popover(container)).toBeNull();
    await fire(document.body, new MouseEvent("mouseup", { bubbles: true }));
    expect(popover(container)).not.toBeNull();
  });

  test("goes away when the selection collapses, on scroll and on Escape", async () => {
    const { container } = await dom.mount(pane());
    const node = text(container, "msg_agent");
    const show = async () => { await select(node, 0, node, 5); expect(popover(container)).not.toBeNull(); };
    await show();
    await act(async () => { window.getSelection()!.removeAllRanges(); });
    await selectionChanged();
    expect(popover(container)).toBeNull();
    await show();
    await fire(container.querySelector("[data-thread-transcript]")!, new Event("scroll"));
    expect(popover(container)).toBeNull();
    await show();
    let outer = 0;
    const listener = () => { outer++; };
    document.addEventListener("keydown", listener);
    await key(document.body, "Escape");
    expect(popover(container)).toBeNull();
    expect(outer).toBe(0);
    await key(document.body, "Escape");
    expect(outer).toBe(1);
    document.removeEventListener("keydown", listener);
  });

  test("knows who wrote the text, and leaves mixed selections unattributed", async () => {
    const { container } = await dom.mount(<ThreadMessages threadId={thread.id} onQuote={() => {}} />);
    const scroller = container.querySelector<HTMLElement>("[data-thread-transcript]")!;
    const extract = async (from: Node, start: number, to: Node, end: number) => {
      await select(from, start, to, end);
      const found = extractTranscriptSelection(scroller);
      return found && { author: found.author, messageId: found.messageId };
    };
    const [owner, agent, team] = [text(container, "msg_owner"), text(container, "msg_agent"), text(container, "msg_team")];
    expect(await extract(owner, 0, owner, 4)).toEqual({ author: "You", messageId: "msg_owner" });
    expect(await extract(agent, 0, text(container, "msg_agent", 1), 4)).toEqual({ author: "Helm", messageId: "msg_agent" });
    expect(await extract(team, 0, team, 5)).toEqual({ author: "Asha", messageId: "msg_team" });
    expect(await extract(owner, 0, agent, 5)).toEqual({ author: undefined, messageId: "msg_owner" });
    // A triple click ends the selection right at the start of the next message.
    expect(await extract(owner, 0, container.querySelector("#msg_agent")!, 0)).toEqual({ author: "You", messageId: "msg_owner" });
    expect(await extract(owner, 2, owner, 2)).toBeUndefined();
  });

  test("not outside messages, without a handler, or in an archived chat", async () => {
    const { container } = await dom.mount(<>{pane()}<p id="outside">Elsewhere</p></>);
    const outside = container.querySelector("#outside")!.firstChild!;
    await select(outside, 0, outside, 4);
    expect(popover(container)).toBeNull();
    await dom.cleanup();
    for (const node of [<ThreadMessages threadId={thread.id} />, pane({ archived: true })]) {
      const plain = await dom.mount(node);
      const target = text(plain.container, "msg_agent");
      await select(target, 0, target, 5);
      expect(popover(plain.container)).toBeNull();
      await dom.cleanup();
    }
  });
});

describe("quotes in the composer", () => {
  test("survive leaving the chat, belong to it, and can be removed", async () => {
    addQuoteDraft(KEY, { text: "first", author: "Helm" });
    addQuoteDraft(KEY, { text: "second" });
    const one = await dom.mount(pane());
    expect(cards(one.container)).toEqual(["1Helmfirst", "2second"]);
    await one.unmount();
    expect(JSON.parse(sessionStorage.getItem(QUOTE_STORAGE_PREFIX + KEY)!)).toMatchObject([{ text: "first" }, { text: "second" }]);

    const other = await dom.mount(<Composer placeholder="Other" draftKey="other" send={async () => {}} />);
    expect(cards(other.container)).toEqual([]);
    await other.unmount();
    const two = await dom.mount(pane());
    await click(button(two.container, "Remove quote"));
    expect(cards(two.container)).toEqual(["1second"]);
    await click(button(two.container, "Remove quote"));
    expect(cards(two.container)).toEqual([]);
    expect(sessionStorage.getItem(QUOTE_STORAGE_PREFIX + KEY)).toBeNull();
  });

  test("go out as blockquotes above the text", async () => {
    addQuoteDraft(KEY, { text: "Check staging first" });
    addQuoteDraft(KEY, { text: "one\n\n\ntwo" });
    const { container } = await dom.mount(pane());
    await type(input(container), "Done, looks good");
    await press(input(container), "Enter");
    expect(sent()).toEqual(["> Check staging first\n\n> one\n>\n> two\n\nDone, looks good"]);
    expect(cards(container)).toEqual([]);
    expect(input(container).value).toBe("");
  });

  test("a quote can be sent on its own", async () => {
    const { container } = await dom.mount(pane());
    expect(button(container, "Send").disabled).toBe(true);
    await act(async () => { addQuoteDraft(KEY, { text: "this" }); });
    expect(button(container, "Send").disabled).toBe(false);
    await click(button(container, "Send"));
    expect(sent()).toEqual(["> this"]);
  });

  test("stay when sending fails; ones added during a slow send stay too", async () => {
    addQuoteDraft(KEY, { text: "keep me" });
    onSend = async () => { throw new Error("offline"); };
    const { container } = await dom.mount(pane());
    await type(input(container), "hello");
    await press(input(container), "Enter");
    expect(cards(container)).toEqual(["1keep me"]);
    expect(input(container).value).toBe("hello");

    let finish = () => {};
    onSend = () => new Promise((resolve) => { finish = resolve; });
    await press(input(container), "Enter");
    await act(async () => { addQuoteDraft(KEY, { text: "late" }); });
    await act(async () => finish());
    expect(sent()).toEqual(["> keep me\n\nhello", "> keep me\n\nhello"]);
    expect(cards(container)).toEqual(["1late"]);
  });

  test("follow the text to the thread when a chat's first message fails", async () => {
    addQuoteDraft(composerDraftKey(undefined, "new")!, { text: "quoted" });
    let threadId: ThreadId | undefined;
    const draft = () => <ChatPane threadId={threadId} composerKey="new" send={async () => {
      threadId = thread.id;
      await view.rerender(draft());
      throw new Error("offline");
    }} />;
    const view = await dom.mount(draft());
    await type(input(view.container), "hello");
    await press(input(view.container), "Enter");
    expect(getDraft(KEY)).toBe("hello");
    expect(cards(view.container)).toEqual(["1quoted"]);
    expect(getQuoteDrafts(composerDraftKey(undefined, "new")!)).toEqual([]);
  });

  test("the store restores a reloaded window's quotes and skips damaged ones", async () => {
    sessionStorage.setItem(`${QUOTE_STORAGE_PREFIX}saved`, JSON.stringify([{ id: "q1", text: "before", author: "You" }, { nope: 1 }]));
    sessionStorage.setItem(`${QUOTE_STORAGE_PREFIX}broken`, "{");
    // A fresh copy of the module is what a reload gets.
    const reloaded = await import(`../lib/composer-quotes?reload=${Date.now()}`) as typeof import("../lib/composer-quotes");
    expect(reloaded.getQuoteDrafts("saved")).toEqual([{ id: "q1", text: "before", author: "You" }]);
    expect(reloaded.getQuoteDrafts("broken")).toEqual([]);
    reloaded.clearAllQuoteDrafts();
    expect(sessionStorage.getItem(`${QUOTE_STORAGE_PREFIX}saved`)).toBeNull();
  });

  test("store helpers", () => {
    addQuoteDraft("a", { text: "  " });
    expect(getQuoteDrafts("a")).toEqual([]);
    addQuoteDraft("a", { text: "1" });
    addQuoteDraft("a", { text: "2" });
    addQuoteDraft("b", { text: "3" });
    removeQuoteDraft("a", getQuoteDrafts("a")[0]!.id);
    moveQuoteDrafts("a", "b");
    expect(getQuoteDrafts("a")).toEqual([]);
    expect(getQuoteDrafts("b").map((quote) => quote.text)).toEqual(["3", "2"]);
    clearQuoteDrafts("b");
    expect(getQuoteDrafts("b")).toEqual([]);
  });
});

describe("composer formatting", () => {
  test("Aa toggles the toolbar and is remembered", async () => {
    const { container, unmount } = await dom.mount(pane());
    const bar = (root: ParentNode) => root.querySelector("[data-composer-format-bar]");
    expect(bar(container)).toBeNull();
    expect(button(container, "Formatting").getAttribute("aria-pressed")).toBe("false");
    await click(button(container, "Formatting"));
    expect(bar(container)).not.toBeNull();
    expect(button(container, "Formatting").getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("helm.composer.formatBar")).toBe("true");
    expect(button(container, "Bold").title).toBe(isMac ? "Bold  ⌘B" : "Bold  Ctrl+B");
    await unmount();
    const again = await dom.mount(pane());
    expect(bar(again.container)).not.toBeNull();
    await click(button(again.container, "Formatting"));
    expect(bar(again.container)).toBeNull();
    expect(localStorage.getItem("helm.composer.formatBar")).toBe("false");
  });

  test("toolbar buttons format the selection and keep it", async () => {
    localStorage.setItem("helm.composer.formatBar", "true");
    const { container } = await dom.mount(pane());
    const node = input(container);
    await write(node, "ship it now", "it");
    const mousedown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await fire(button(container, "Bold"), mousedown);
    expect(mousedown.defaultPrevented).toBe(true);
    await click(button(container, "Bold"));
    expect([node.value, selected(node), document.activeElement === node]).toEqual(["ship **it** now", "it", true]);
    await click(button(container, "Bold"));
    expect([node.value, selected(node)]).toEqual(["ship it now", "it"]);
    await click(button(container, "Bulleted list"));
    expect(node.value).toBe("- ship it now");
    await click(button(container, "Numbered list"));
    expect(node.value).toBe("1. ship it now");
    await click(button(container, "Numbered list"));
    await click(button(container, "Block quote"));
    expect(node.value).toBe("> ship it now");
    expect(getDraft(KEY)).toBe("> ship it now");
  });

  test("shortcuts work with the toolbar closed and stay in the composer", async () => {
    const { container } = await dom.mount(pane());
    const node = input(container);
    let leaked = 0;
    const listener = () => { leaked++; };
    window.addEventListener("keydown", listener);
    for (const [name, extra, expected] of [
      ["b", {}, "say **hi**"], ["i", {}, "say *hi*"], ["e", {}, "say `hi`"], ["k", {}, "say [hi](https://)"],
      ["X", { shiftKey: true }, "say ~~hi~~"], ["E", { shiftKey: true }, "say \n```\nhi\n```"],
      ["&", { shiftKey: true, code: "Digit7" }, "1. say hi"], ["*", { shiftKey: true, code: "Digit8" }, "- say hi"], ["(", { shiftKey: true, code: "Digit9" }, "> say hi"],
    ] as const) {
      await write(node, "say hi", "hi");
      expect((await combo(node, name, extra)).defaultPrevented).toBe(true);
      expect(node.value).toBe(expected);
    }
    expect(leaked).toBe(0);
    await combo(node, "p");
    expect(leaked).toBe(1);
    window.removeEventListener("keydown", listener);
  });

  test("composerFormatShortcut takes exactly the platform's modifier", () => {
    const base = { key: "b", shiftKey: false, metaKey: false, ctrlKey: false, altKey: false };
    expect(composerFormatShortcut({ ...base, metaKey: true }, true)).toBe("bold");
    expect(composerFormatShortcut({ ...base, ctrlKey: true }, false)).toBe("bold");
    // Ctrl+B / Ctrl+E / Ctrl+K are caret keys on macOS.
    expect(composerFormatShortcut({ ...base, ctrlKey: true }, true)).toBeUndefined();
    expect(composerFormatShortcut({ ...base, metaKey: true }, false)).toBeUndefined();
    for (const extra of [{ altKey: true }, { shiftKey: true }, { key: "c", shiftKey: true }, { key: "p" }, { key: "j" }, { key: "7", code: "Digit7" }, { key: "Enter", shiftKey: true }]) {
      expect(composerFormatShortcut({ ...base, metaKey: true, ...extra }, true)).toBeUndefined();
    }
  });

  test("⌘B then ⌘I quickly isn't a double-tapped ⌘", async () => {
    const { container } = await dom.mount(pane());
    const mod = isMac ? "Meta" : "Control";
    const bare = (kind: string) => ({ type: kind, key: mod, metaKey: false, ctrlKey: false });
    navDoubleTap.useClock(() => 0);
    navDoubleTap.handle(bare("keydown"), isMac);
    await combo(input(container), "b");
    navDoubleTap.handle(bare("keyup"), isMac);
    expect(navDoubleTap.handle(bare("keydown"), isMac)).toBe(false);
  });

  test("Shift+Enter continues lists, Tab indents them; plain text keeps both keys", async () => {
    const { container } = await dom.mount(pane());
    const node = input(container);
    await write(node, "1. one");
    expect((await key(node, "Enter", { shiftKey: true })).defaultPrevented).toBe(true);
    expect([node.value, node.selectionStart]).toEqual(["1. one\n2. ", 10]);
    await key(node, "Enter", { shiftKey: true });
    expect(node.value).toBe("1. one\n");
    await write(node, "- one");
    expect((await key(node, "Tab")).defaultPrevented).toBe(true);
    expect(node.value).toBe("  - one");
    await key(node, "Tab", { shiftKey: true });
    expect(node.value).toBe("- one");
    await write(node, "plain");
    expect((await key(node, "Enter", { shiftKey: true })).defaultPrevented).toBe(false);
    expect((await key(node, "Tab")).defaultPrevented).toBe(false);
    expect([node.value, sent()]).toEqual(["plain", []]);
  });

  test("pasting a URL over selected text links it", async () => {
    const { container } = await dom.mount(<Composer placeholder="Message Helm…" send={async () => {}} />);
    const node = input(container);
    await write(node, "see docs", "docs");
    expect((await paste(node, "https://a.test")).defaultPrevented).toBe(true);
    expect([node.value, node.selectionStart]).toEqual(["see [docs](https://a.test)", 26]);
    expect((await paste(node, "https://a.test")).defaultPrevented).toBe(false);
  });

  test("Preview renders the message with its quotes and goes back to editing", async () => {
    localStorage.setItem("helm.composer.formatBar", "true");
    addQuoteDraft(KEY, { text: "Check staging" });
    const { container } = await dom.mount(pane());
    const node = input(container);
    const preview = () => container.querySelector<HTMLElement>("[data-composer-preview]");
    const toggle = () => click(container.querySelector<HTMLElement>("[data-composer-preview-toggle]")!);
    await type(node, "it is **done**");
    await toggle();
    expect(preview()!.querySelector("blockquote")!.textContent!.trim()).toBe("Check staging");
    expect(preview()!.querySelector("strong")!.textContent).toBe("done");
    expect(button(container, "Bold").disabled).toBe(true);
    await toggle();
    expect(preview()).toBeNull();
    expect(node.value).toBe("it is **done**");

    // Focusing the text, closing the toolbar and sending all leave the preview.
    node.blur();
    await toggle();
    await act(async () => node.focus());
    expect(preview()).toBeNull();
    await toggle();
    await click(button(container, "Formatting"));
    expect(preview()).toBeNull();
    await click(button(container, "Formatting"));
    await toggle();
    expect(preview()).not.toBeNull();
    await click(button(container, "Send"));
    expect(preview()).toBeNull();
    expect(sent()).toEqual(["> Check staging\n\nit is **done**"]);
  });
});
