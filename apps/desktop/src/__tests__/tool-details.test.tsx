import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { newId, toolRowBudget, type ThreadMessage, type ToolCall } from "@helm/protocol";
import { ThreadMessages } from "../components/ThreadMessages";
import { PodUnreachableError } from "../lib/helm-client";
import { applyEvent, TOOL_BUDGET_CHARS, useHelmStore } from "../store/useHelmStore";
import { button, click, installDom, type TestDom } from "./helpers/dom";
import { fakeTransport, storeHarness } from "./helpers/store";

let dom: TestDom;
beforeEach(async () => { dom = await installDom(); });
afterEach(async () => { await dom.cleanup(); await dom.restore(); });
// After the hook above, so nothing is mounted when it resets the store.
storeHarness();

const threadId = newId("thread");
const agentId = newId("agent");
const store = () => useHelmStore.getState();
const bash = (id: string, overrides: Partial<ToolCall> = {}): ToolCall => ({
  id, tool: "bash", input: { command: `cat ${id}.log`, note: "n".repeat(200) }, output: `${id} start ${"x".repeat(3000)} ${id} end`, status: "succeeded", ...overrides,
});
const reply = (minute: number, toolCalls: ToolCall[], content = `Answer ${minute}`): ThreadMessage => ({
  id: newId("message"), threadId, authorType: "agent", authorId: agentId, authorName: "Helm", content,
  attachments: [], toolCalls, createdAt: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(),
});

interface PodOptions { budget?: number; ignoresBudget?: boolean; ignoresToolCallId?: boolean }
/** A pod holding `messages`, trimming pages as the real one does (`budget` stands in for the one the desktop asks for). */
function pod(messages: ThreadMessage[], { budget = 0, ignoresBudget, ignoresToolCallId }: PodOptions = {}) {
  const fetches: { answer: () => void; fail: (error: Error) => void }[] = [];
  const calls = fakeTransport({
    "runs.list": () => ({ items: [] }),
    "threads.messages": () => {
      const fit = ignoresBudget ? (call: ToolCall) => call : toolRowBudget(budget);
      return { items: [...messages].reverse().map((message) => ({ ...message, toolCalls: message.toolCalls.map(fit) })) };
    },
    "threads.message": ({ messageId, toolCallId }: { messageId: string; toolCallId?: string }) => new Promise((resolve, reject) => {
      const message = messages.find((item) => item.id === messageId)!;
      const toolCalls = ignoresToolCallId ? message.toolCalls : message.toolCalls.filter((call) => call.id === toolCallId);
      fetches.push({ answer: () => resolve({ message: { ...message, toolCalls } }), fail: reject });
    }),
  });
  return { fetches, pages: () => calls.filter(({ method }) => method === "threads.messages") };
}
const answer = (fetch: { answer: () => void } | undefined) => act(async () => fetch!.answer());
const open = async (origin = "http://pod.example:4242") => {
  useHelmStore.setState({ streamOnline: true, origin });
  await act(() => store().loadMessages(threadId));
  return (await dom.mount(<ThreadMessages threadId={threadId} />)).container;
};
const row = (root: ParentNode, index: number) => root.querySelectorAll<HTMLElement>("[data-tool-call]")[index]!;
const toggle = (root: ParentNode, index: number) => click(row(root, index).querySelector("button")!);
const values = (node: Element) => [...node.querySelectorAll("pre")].map((pre) => pre.textContent);
const state = (node: Element) => node.querySelector("[data-tool-details]")?.getAttribute("data-tool-details") ?? undefined;
const whole = (call: ToolCall) => [JSON.stringify(call.input, null, 2), call.output as string];

test("rows look the same closed, and an opened one loads its own values whole, once", async () => {
  const failed = bash("b", { status: "failed", output: undefined, error: `Error: ${"e".repeat(500)}` });
  const messages = [reply(1, [bash("a"), failed])];
  pod(messages, { ignoresBudget: true });
  let root = await open();
  await click(button(root, "2 tool calls · 1 failed"));
  const before = root.innerHTML;
  await dom.cleanup();

  useHelmStore.setState({ messages: {} });
  const { fetches, pages } = pod(messages);
  root = await open();
  await click(button(root, "2 tool calls · 1 failed"));
  expect(pages()[0]!.params).toMatchObject({ toolRowBudgetChars: TOOL_BUDGET_CHARS });
  expect(store().messages[threadId]![0]!.toolCalls[0]).toMatchObject({ input: null, omitted: ["input", "output"] });
  expect(root.innerHTML).toBe(before);
  expect(fetches).toHaveLength(0);

  await toggle(root, 0);
  expect(state(row(root, 0))).toBe("loading");
  expect(values(row(root, 0))).toEqual([]);
  // Closed and opened again on the way: still one request.
  await toggle(root, 0);
  await toggle(root, 0);
  await answer(fetches[0]);
  expect(values(row(root, 0))).toEqual(whole(messages[0]!.toolCalls[0]!));
  await toggle(root, 0);
  await toggle(root, 0);
  expect(values(row(root, 0))).toEqual(whole(messages[0]!.toolCalls[0]!));
  expect(fetches).toHaveLength(1);

  await toggle(root, 1);
  expect(row(root, 1).textContent).toContain(failed.error!);
  await answer(fetches[1]);
  expect(values(row(root, 1))).toEqual([JSON.stringify(failed.input, null, 2)]);
});

test("calls merged from several messages each load from their own message", async () => {
  const messages = [reply(1, [bash("item_1", { output: "first" })]), reply(2, [bash("item_2", { output: "second" })], ""), reply(3, [bash("item_3", { output: "third" })], "")];
  const { fetches } = pod(messages);
  const root = await open();
  await click(button(root, "3 tool calls"));
  await toggle(root, 2);
  await toggle(root, 1);
  await answer(fetches[1]);
  await answer(fetches[0]);
  expect(values(row(root, 1))[1]).toBe("second");
  expect(values(row(root, 2))[1]).toBe("third");
});

test("a pod on this computer is asked for whole pages", async () => {
  const { pages } = pod([reply(1, [bash("a")])], { ignoresBudget: true });
  for (const origin of ["http://127.0.0.1:4242", "http://localhost:4242"]) await open(origin);
  expect(pages().map(({ params }) => Object.keys(params as object))).toEqual([["threadId", "limit"], ["threadId", "limit"]]);
});

test("a failure is shown with Retry", async () => {
  const messages = [reply(1, [bash("a")])];
  const { fetches } = pod(messages);
  const root = await open();
  await click(button(root, "1 tool call"));
  await act(async () => fetches[0]!.fail(new Error("pod is busy")));
  expect(state(root)).toBe("failed");
  expect(root.querySelector("[role=alert]")!.textContent).toContain("pod is busy");
  await click(button(root, "Retry"));
  expect(state(root)).toBe("loading");
  await answer(fetches[1]);
  expect(values(row(root, 0))).toEqual(whole(messages[0]!.toolCalls[0]!));
});

test("a drop while loading asks again, and an offline row loads when the connection is back", async () => {
  const { fetches } = pod([reply(1, [bash("a")])]);
  const root = await open();
  await click(button(root, "1 tool call"));
  await act(async () => fetches[0]!.fail(new PodUnreachableError("gone")));
  expect(state(root)).toBe("loading");
  expect(fetches).toHaveLength(2);
  await act(async () => { useHelmStore.setState({ streamOnline: false }); });
  await act(async () => fetches[1]!.fail(new PodUnreachableError("gone")));
  expect(root.querySelector("[role=alert]")!.textContent).toContain("Not connected");
  const asked = fetches.length;
  await act(async () => { useHelmStore.setState({ streamOnline: true }); });
  expect(fetches).toHaveLength(asked + 1);
  await answer(fetches.at(-1));
  expect(values(root)).toHaveLength(2);
});

test("an open row survives a refresh and other live events; a live copy of its message wins without a download", async () => {
  const messages = [reply(1, [bash("a"), bash("b")])];
  const { fetches } = pod(messages);
  const root = await open();
  await click(button(root, "2 tool calls"));
  await toggle(root, 0);
  await answer(fetches[0]);
  const shown = values(row(root, 0));
  await act(() => store().loadMessages(threadId));
  await act(async () => useHelmStore.setState((s) => applyEvent(s, { type: "message.created", message: reply(2, []) })));
  expect(values(row(root, 0))).toEqual(shown);

  await toggle(root, 1);
  const live = { ...messages[0]!, toolCalls: [bash("a"), bash("b", { output: "live output" })] };
  await act(async () => useHelmStore.setState((s) => applyEvent(s, { type: "message.created", message: live })));
  expect(values(row(root, 1))[1]).toBe("live output");
  await answer(fetches[1]);
  expect(values(row(root, 1))[1]).toBe("live output");
  await act(() => store().loadMessages(threadId));
  expect(store().messages[threadId]!.find((message) => message.id === live.id)).toEqual(live);
  expect(fetches).toHaveLength(2);
});

test("older pods: whole pages need no loading, and a reply with every call still fills the right row", async () => {
  const messages = [reply(1, [bash("a"), bash("b")])];
  const old = pod(messages, { ignoresBudget: true });
  let root = await open();
  await click(button(root, "2 tool calls"));
  await toggle(root, 1);
  expect(values(row(root, 1))).toEqual(whole(messages[0]!.toolCalls[1]!));
  expect(old.fetches).toHaveLength(0);
  await dom.cleanup();

  useHelmStore.setState({ messages: {} });
  const { fetches } = pod(messages, { ignoresToolCallId: true });
  root = await open();
  await click(button(root, "2 tool calls"));
  await toggle(root, 1);
  await answer(fetches[0]);
  expect(values(row(root, 1))).toEqual(whole(messages[0]!.toolCalls[1]!));
});

test("opening a row stops following the newest reply when it pushes that out of view; its values arriving do not scroll", async () => {
  const { fetches } = pod([reply(1, [bash("a")])]);
  const root = await open();
  const scroller = root.querySelector<HTMLElement>("[data-thread-transcript]")!;
  let height = 1000;
  Object.defineProperties(scroller, { scrollHeight: { get: () => height }, clientHeight: { get: () => 400 } });
  scroller.scrollTop = 600;
  // Closed, a new message is followed.
  height = 1010;
  await act(async () => useHelmStore.setState((s) => applyEvent(s, { type: "message.created", message: reply(2, []) })));
  expect(scroller.scrollTop).toBe(1010);
  scroller.scrollTop = 610;

  // The loading line alone reaches a little past the bottom: from here on the row is being read.
  height = 1050;
  await click(button(root, "1 tool call"));
  await act(async () => useHelmStore.setState((s) => applyEvent(s, { type: "message.delta", threadId, runId: newId("run"), messageId: newId("message"), delta: "text" })));
  expect(scroller.scrollTop).toBe(610);
  height = 1400;
  await answer(fetches[0]);
  expect(scroller.scrollTop).toBe(610);
  expect(root.querySelector('[aria-label="Jump to latest message"]')).not.toBeNull();
  await act(async () => useHelmStore.setState((s) => applyEvent(s, { type: "message.created", message: reply(3, []) })));
  expect(scroller.scrollTop).toBe(610);

  // Closed again, back at the bottom: following resumes.
  height = 1010;
  await click(button(root, "1 tool call"));
  height = 1020;
  await act(async () => useHelmStore.setState((s) => applyEvent(s, { type: "message.created", message: reply(4, []) })));
  expect(scroller.scrollTop).toBe(1020);
});

test("values loaded for a chat go when the chat leaves memory", async () => {
  const kept = reply(1, [bash("a")]);
  const other = { ...reply(2, [bash("b")]), threadId: newId("thread") };
  const { fetches } = pod([kept, other]);
  const load = async (message: ThreadMessage, index: number) => {
    const loading = store().loadToolDetails(message.threadId, message.id, message.toolCalls[0]!);
    fetches[index]!.answer();
    await loading;
  };
  useHelmStore.setState({ messages: { [threadId]: [kept] } });
  await load(kept, 0);
  expect(Object.keys(store().toolDetails)).toEqual([threadId]);
  useHelmStore.setState({ messages: { [other.threadId]: [other] } });
  await load(other, 1);
  expect(Object.keys(store().toolDetails)).toEqual([other.threadId]);
});
