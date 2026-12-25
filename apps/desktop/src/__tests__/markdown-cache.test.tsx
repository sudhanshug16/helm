import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { helmAgentTemplate, newId, nowIso, type AgentId, type AgentRole, type HelmStreamEvent, type RunId, type Thread, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { MessageRow, ThreadMessages } from "../components/ThreadMessages";
import { Markdown, markdownCache } from "../components/ui";
import { applyEvent, useHelmStore, type HelmState } from "../store/useHelmStore";
import { button, click, installDom, type TestDom } from "./helpers/dom";

const initial: HelmState = { ...useHelmStore.getInitialState() };
const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const thread: Thread = {
  id: newId("thread") as ThreadId, roleId: role.id, title: "Chat", kind: "side_chat", status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
};
const message = (id: string, content: string, overrides: Partial<ThreadMessage> = {}): ThreadMessage => ({
  id: id as ThreadMessage["id"], threadId: thread.id, authorType: "agent", authorId: role.id, authorName: "Helm", content, attachments: [], toolCalls: [],
  createdAt: "2026-12-22T09:00:00.000Z", ...overrides,
});

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const SAMPLES: Record<string, string> = {
  empty: "",
  prose: "First line\nsecond line with **bold**, _italic_, ~~gone~~ and `code`.\n\nNext paragraph.  \nHard break.",
  headings: "# One\n\n## Two\n\nSetext\n---\n\n> quote\n> > nested\n\n---",
  lists: "1. one\n2. two\n   - nested\n   - again\n\n- [x] done\n- [ ] not done",
  table: "| Name | Count |\n| :--- | ---: |\n| a \\| b | **1** |\n| c | `2` |",
  code: "```ts\nconst a = 1 < 2;\n```\n\n```\nplain\n```\n\n    indented",
  links: "[web](https://example.com/a?b=1) https://example.com/auto [slack](slack://channel?team=T1&id=C1) [app](linear://issue/1) [bad](javascript:alert(1)) [mail](mailto:a@example.com) [ref][r]\n\n[r]: https://example.com/ref \"Title\"",
  images: `![inline](${PNG}) ![remote](https://example.com/a.png) ![](nope)`,
  html: "Before <b>raw</b> <script>alert(1)</script>\n\n<div>block</div>\n\nAfter &amp; &lt;",
  footnotes: "Text[^1] and more[^note].\n\n[^1]: First\n[^note]: Second",
  unicode: "नमस्ते 👋🏽 — “quotes” @someone #123",
  unfinished: "**open and `open\n\n```js\nnever closed",
};

let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
beforeEach(() => {
  markdownCache.clear();
  useHelmStore.setState({ call: (() => new Promise(() => {})) as unknown as HelmState["call"], roles: [role], threads: [thread] });
});
afterEach(async () => { await dom.cleanup(); useHelmStore.setState(initial, true); });
afterAll(() => dom.restore());

describe("Markdown cache", () => {
  for (const [name, content] of Object.entries(SAMPLES)) {
    test(`renders the same HTML with and without the cache: ${name}`, async () => {
      const plain = await dom.mount(<Markdown content={content} className="markdown-chat" />);
      expect(markdownCache.size).toBe(0);
      const miss = await dom.mount(<Markdown content={content} className="markdown-chat" cached />);
      expect(markdownCache.has(content)).toBe(true);
      const hit = await dom.mount(<Markdown content={content} className="markdown-chat" cached />);
      expect(miss.container.innerHTML).toBe(plain.container.innerHTML);
      expect(hit.container.innerHTML).toBe(plain.container.innerHTML);
      expect(markdownCache.size).toBe(1);
    });
  }

  test("the same text keeps each place's own props and state", async () => {
    const content = "Run this:\n\n```sh\nls\n```";
    const a = await dom.mount(<Markdown content={content} className="markdown-chat" cached />);
    const b = await dom.mount(<Markdown content={content} cached />);
    expect(markdownCache.size).toBe(1);
    expect(a.container.firstElementChild!.className).toBe("markdown markdown-chat");
    expect(b.container.firstElementChild!.className).toBe("markdown");

    // "Copied" shows only on the block that was clicked.
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } });
    await click(button(a.container, "Copy code"));
    expect(a.container.querySelector("[aria-label='Copied code']")).not.toBeNull();
    expect(b.container.querySelector("[aria-label='Copied code']")).toBeNull();
  });

  test("a cached link reads the desktop bridge when clicked, not when it was parsed", async () => {
    const view = await dom.mount(<Markdown content="[issue](linear://issue/1)" cached />);
    const link = view.container.querySelector("a")!;
    link.target = ""; // Keep happy-dom from opening a window for the click Helm leaves alone.
    const opened: string[] = [];
    let prevented = false;
    const clickLink = () => act(async () => {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true });
      link.dispatchEvent(event);
      prevented = event.defaultPrevented;
    });
    await clickLink();
    expect(prevented).toBe(false);
    Object.assign(window, { helmDesktop: { browser: { openUrl: async (url: string) => { opened.push(url); } } } });
    try {
      await clickLink();
      expect(prevented).toBe(true);
      expect(opened).toEqual(["linear://issue/1"]);
    } finally { delete (window as { helmDesktop?: unknown }).helmDesktop; }
  });
});

describe("transcript use of the cache", () => {
  test("message props around the same text are never cached", async () => {
    const agent = await dom.mount(<MessageRow message={message("msg_a", "Same **text**")} focused={false} />);
    const owner = await dom.mount(<MessageRow message={message("msg_b", "Same **text**", { authorType: "owner", authorId: "owner", authorName: "Owner" })} focused onFork={async () => {}} />);
    expect(markdownCache.size).toBe(1);
    expect(agent.container.querySelector("[aria-label='Branch from this message']")).toBeNull();
    expect(owner.container.querySelector("[aria-label='Branch from this message']")).not.toBeNull();
    expect(owner.container.querySelector("[data-owner-bubble] strong")!.textContent).toBe("text");
  });

  test("an edited message shows its new text", async () => {
    const view = await dom.mount(<MessageRow message={message("msg_a", "Old **text**")} focused={false} />);
    await view.rerender(<MessageRow message={message("msg_a", "New _text_")} focused={false} />);
    expect(view.container.querySelector(".markdown")!.innerHTML).toBe("<p>New <em>text</em></p>");
    await view.rerender(<MessageRow message={message("msg_a", "Old **text**")} focused={false} />);
    expect(view.container.querySelector(".markdown")!.innerHTML).toBe("<p>Old <strong>text</strong></p>");
  });

  test("streaming adds no entries; the finished message adds one, and reopening the chat reuses it", async () => {
    useHelmStore.setState({ messages: { [thread.id]: [] } });
    const view = await dom.mount(<ThreadMessages threadId={thread.id} />);
    const receive = (event: HelmStreamEvent) => act(async () => { useHelmStore.setState((state) => applyEvent(state, event)); });
    const runId = newId("run") as RunId;
    const messageId = "msg_live" as ThreadMessage["id"];
    for (const delta of ["Here ", "is **a", " reply**", " with `code`."]) await receive({ type: "message.delta", threadId: thread.id, runId, messageId, delta });
    expect(view.container.querySelector("[data-streaming] strong")!.textContent).toBe("a reply");
    expect(markdownCache.size).toBe(0);

    const content = "Here is **a reply** with `code`.";
    await act(async () => { useHelmStore.setState({ streaming: {}, messages: { [thread.id]: [message(messageId, content)] } }); });
    expect(view.container.querySelector("[data-streaming]")).toBeNull();
    expect(markdownCache.size).toBe(1);
    const parsed = markdownCache.get(content);
    const html = view.container.querySelector(".markdown")!.innerHTML;

    await view.unmount();
    const reopened = await dom.mount(<ThreadMessages threadId={thread.id} />);
    expect(reopened.container.querySelector(".markdown")!.innerHTML).toBe(html);
    expect(markdownCache.size).toBe(1);
    expect(markdownCache.get(content)).toBe(parsed);
  });
});
