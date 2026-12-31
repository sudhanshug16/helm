import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { newId, nowIso, type AgentRole, type MessageId, type RunId, type Thread, type ThreadMessage } from "@helm/protocol";
import { observeSelectionActions } from "../lib/selection-actions";
import { ThreadMessages } from "../components/ThreadMessages";
import { useHelmStore } from "../store/useHelmStore";
import { installDom, type TestDom } from "./helpers/dom";

const roleId = newId("agent"), threadId = newId("thread");
const role = { id: roleId, slug: "helm", name: "Helm", model: { provider: "anthropic", model: "m" } } as unknown as AgentRole;
const thread: Thread = { id: threadId, roleId, title: "Offers", kind: "side_chat", status: "active", autoArchiveOnTaskLand: false, unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso() };
const message = (id: MessageId, content: string): ThreadMessage => ({ id, threadId, authorType: "agent", authorId: roleId, authorName: "Helm", content, attachments: [], toolCalls: [], createdAt: nowIso() }) as unknown as ThreadMessage;
const live = (id: MessageId, text: string) => ({ streaming: { [id]: { threadId, runId: newId("run") as RunId, text, segments: [{ kind: "text" as const, text }] } } });

describe("selecting while a chat goes on", () => {
  const initial = useHelmStore.getState();
  let dom: TestDom;
  beforeAll(async () => { dom = await installDom(); });
  afterAll(() => dom.restore());
  beforeEach(() => { useHelmStore.setState({ ...initial, roles: [role], threads: [thread] }, true); });
  afterEach(async () => { await dom.cleanup(); useHelmStore.setState(initial, true); });
  const say = async (id: MessageId, text: string) => { await act(async () => { useHelmStore.setState(live(id, text) as never); }); };
  /** The list, as tall as a test says: a test page has no layout. */
  const list = (container: ParentNode) => {
    const node = container.querySelector<HTMLElement>("[data-thread-transcript]")!, size = { height: 1000, top: 600 };
    Object.defineProperties(node, { scrollHeight: { get: () => size.height }, clientHeight: { get: () => 400 }, scrollTop: { get: () => size.top, set: (value: number) => { size.top = value; } } });
    return { node, size };
  };
  const select = (node: Node, from: number, to: number) => window.getSelection()!.setBaseAndExtent(node, from, node, to);

  test("the list follows an answer, but not under a pressed button or a selection", async () => {
    const first = newId("message"), answer = newId("message");
    useHelmStore.setState({ messages: { [threadId]: [message(first, "Offer one costs ten.")] } });
    const { container } = await dom.mount(<ThreadMessages threadId={threadId} />); const { node, size } = list(container);
    size.height = 1100; await say(answer, "a"); expect(size.top).toBe(1100);
    const press = (name: string) => { const event = new window.Event(name, { bubbles: true }); Object.defineProperty(event, "button", { value: 0 }); node.dispatchEvent(event as unknown as Event); };
    await act(async () => press("pointerdown")); size.height = 1300; await say(answer, "a b"); expect(size.top).toBe(1100);
    select(container.querySelector(`#${first} .markdown p`)!.firstChild!, 0, 9);
    await act(async () => press("pointerup")); size.height = 1800; await Bun.sleep(520); await say(answer, "a b c"); expect(size.top).toBe(1100);
    expect(String(window.getSelection())).toBe("Offer one"); expect(container.textContent).toContain("Jump to latest");
    window.getSelection()!.removeAllRanges(); await say(answer, "a b c d"); expect(size.top).toBe(1800); expect(container.textContent).not.toContain("Jump to latest");
  });

  test("what is selected in an answer stays selected when it ends, in the same direction", async () => {
    const answer = newId("message"), text = "The price is **ten** euros.\n\nMoving costs more.";
    useHelmStore.setState({ messages: { [threadId]: [] } });
    const { container } = await dom.mount(<ThreadMessages threadId={threadId} />); await say(answer, text);
    const [one, two] = [...container.querySelectorAll("[data-streaming] .markdown p")];
    window.getSelection()!.setBaseAndExtent(two!.firstChild!, 6, one!.firstChild!, 4);
    const was = String(window.getSelection()); expect(was).toContain("price is ten euros.");
    await act(async () => { useHelmStore.setState({ streaming: {}, messages: { [threadId]: [message(answer, text)] } }); });
    expect(container.querySelector("[data-streaming]")).toBeNull();
    const now = window.getSelection()!; expect(String(now)).toBe(was); expect(container.querySelector(`#${answer}`)!.contains(now.anchorNode)).toBe(true); expect(now.anchorOffset).toBe(6); expect(now.focusOffset).toBe(4);
  });

  test("an answer that ends with other words selects nothing by mistake", async () => {
    const answer = newId("message"); useHelmStore.setState({ messages: { [threadId]: [] } });
    const { container } = await dom.mount(<ThreadMessages threadId={threadId} />); await say(answer, "The price is ten.");
    select(container.querySelector("[data-streaming] .markdown p")!.firstChild!, 4, 9);
    await act(async () => { useHelmStore.setState({ streaming: {}, messages: { [threadId]: [message(answer, "It costs ten.")] } }); });
    expect(container.querySelector(`#${answer}`)!.contains(window.getSelection()!.anchorNode)).toBe(false);
  });

  test("a drag counts even when the window loses the focus and gets it back in the middle", async () => {
    const box = document.createElement("div"); document.body.append(box); const seen: unknown[] = [];
    const actions = observeSelectionActions({ element: box, onSelection: (release) => { seen.push(release); }, onDismiss: () => {} });
    const mouse = (target: EventTarget, name: string) => target.dispatchEvent(Object.assign(new window.Event(name, { bubbles: true }) as unknown as Event, { button: 0, clientX: 30, clientY: 40, detail: 1, isPrimary: true, pointerType: "mouse" }));
    mouse(box, "pointerdown"); mouse(box, "mousedown"); window.dispatchEvent(new window.Event("blur") as unknown as Event); window.dispatchEvent(new window.Event("focus") as unknown as Event);
    mouse(box, "pointerup"); mouse(box, "mouseup"); await Bun.sleep(40);
    expect(seen).toEqual([{ x: 30, y: 40 }]); actions.dispose(); box.remove();
  });

  test("Cite stays through a moment without the focus, goes when it is away for good, and comes back with it", async () => {
    const box = document.createElement("div"), button = document.createElement("button"); document.body.append(box); let shown = false; const seen: unknown[] = [];
    const actions = observeSelectionActions({ element: box, getActionElement: () => shown ? button : null, onSelection: () => { shown = true; seen.push("cite"); }, onDismiss: () => { shown = false; } });
    const mouse = (name: string) => box.dispatchEvent(Object.assign(new window.Event(name, { bubbles: true }) as unknown as Event, { button: 0, clientX: 30, clientY: 40, detail: 1, isPrimary: true, pointerType: "mouse" }));
    const turn = (name: string) => window.dispatchEvent(new window.Event(name) as unknown as Event);
    for (const name of ["pointerdown", "mousedown", "pointerup", "mouseup"]) mouse(name);
    await Bun.sleep(40); expect(shown).toBe(true);
    turn("blur"); expect(shown).toBe(true); await Bun.sleep(20); turn("focus"); box.dispatchEvent(new window.Event("focusin", { bubbles: true }) as unknown as Event); await Bun.sleep(250); expect(shown).toBe(true);
    turn("blur"); await Bun.sleep(250); expect(shown).toBe(false);
    turn("focus"); await Bun.sleep(40); expect(shown).toBe(true); expect(seen).toHaveLength(2);
    actions.dispose(); box.remove();
  });
});
