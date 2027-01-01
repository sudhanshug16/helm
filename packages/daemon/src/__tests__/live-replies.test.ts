/** A client that joins or rejoins in the middle of a reply shows exactly what one that never left shows. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { newId, type AgentRun, type HelmServerFrame, type LiveMessage, type MessageId, type ThreadId, type ToolCall } from "@helm/protocol";
import { z } from "zod";
import type { MockTurn } from "../llm/router";
import { publishToolCall } from "../agents/tool-call-stream";
import type { EventHub } from "../stream/event-hub";
import { cleanupDirs, openStream, startDaemon, until, type TestDaemon } from "./helpers";

let t: TestDaemon;
/** The model's side of each request: the test writes the reply piece by piece, then ends it. */
let turns: { say: (text: string) => void; end: (turn?: MockTurn) => void; fail: (error: Error) => void }[] = [];
const hub = () => (t.daemon as unknown as { hub: EventHub }).hub;

beforeAll(async () => {
  t = await startDaemon({
    script: (req) => {
      const { promise, resolve, reject } = Promise.withResolvers<MockTurn>();
      let text = "";
      turns.push({
        say: (delta) => { text += delta; req.onTextDelta?.(delta); },
        // The mock streams `text` itself, so what was already streamed is not repeated here: the block is added by hand.
        end: (turn = {}) => { req.onTextDelta = undefined; resolve({ text, ...turn }); },
        fail: reject,
      });
      return promise;
    },
  });
  t.daemon.tools.register({
    name: "test_lookup", title: "Lookup", description: "Looks something up.", input: z.object({ q: z.string() }), readOnly: true,
    run: async ({ q }) => ({ found: q }),
  });
});
afterAll(async () => { await t.stop(); cleanupDirs(); });
beforeEach(() => { turns = []; });

/** What a client shows: replies by message id, built from the events alone. */
type View = Record<string, { text: string; order: string[]; calls: Record<string, ToolCall["status"]> }>;
function show(frames: readonly HelmServerFrame[]): View {
  let view: View = {};
  let seq = -1;
  const entry = (id: string) => (view[id] ??= { text: "", order: [], calls: {} });
  const say = (id: string, text: string) => {
    if (!text) return;
    const item = entry(id);
    item.text += text;
    if (item.order.at(-1)?.startsWith("text:")) item.order[item.order.length - 1] += text;
    else item.order.push(`text:${text}`);
  };
  const call = (id: string, next: ToolCall) => {
    const item = entry(id);
    if (!(next.id in item.calls)) item.order.push(`tool:${next.id}`);
    item.calls[next.id] = next.status;
  };
  for (const frame of frames) {
    if (frame.kind !== "event") continue;
    const { event } = frame;
    if (event.type === "message.live") {
      view = {};
      for (const { messageId, text, tools } of event.messages) {
        let from = 0;
        for (const tool of tools) { say(messageId, text.slice(from, tool.at)); from = tool.at; call(messageId, tool.call); }
        say(messageId, text.slice(from));
      }
      continue;
    }
    if (event.type === "heartbeat") continue;
    if (frame.seq <= seq) throw new Error("an event arrived twice");
    seq = frame.seq;
    if (event.type === "message.delta") say(event.messageId, event.delta);
    else if (event.type === "message.tool_call") call(event.messageId, event.toolCall);
    else if (event.type === "message.created") {
      delete view[event.message.id];
      for (const [id, item] of Object.entries(view)) {
        for (const { id: stored } of event.message.toolCalls) { delete item.calls[stored]; item.order = item.order.filter((part) => part !== `tool:${stored}`); }
        if (!item.order.length) delete view[id];
      }
    } else if (event.type === "run.finished") view = {};
  }
  return view;
}

async function join(sinceSeq?: number, before?: () => void) {
  const stream = await openStream(t.url);
  await stream.waitFor((frame) => frame.kind === "hello");
  // Everything published between here and the pod reading the request has to be in the answer.
  stream.send({ kind: "subscribe", topics: [], ...(sinceSeq !== undefined && { sinceSeq }) });
  before?.();
  const client = {
    ...stream,
    seq: () => Math.max(0, ...stream.frames.flatMap((frame) => frame.kind === "event" ? [frame.seq] : [])),
    live: () => stream.frames.flatMap((frame) => frame.kind === "event" && frame.event.type === "message.live" ? [frame.event.messages] : []),
    /** Everything published so far has arrived. */
    settled: async () => { const { lastSeq } = hub(); await until(() => client.live().length && client.seq() >= lastSeq); },
  };
  return client;
}

async function startReply() {
  // Its own chat, so one failing test does not hold up the next one's run.
  const { id } = t.daemon.core.createThread({ kind: "side_chat", title: "Chat" });
  const { runId, threadId } = await t.rpc("run.dispatch", { threadId: id, content: "Tell me" }) as { runId: AgentRun["id"]; threadId: ThreadId };
  await until(() => turns.length);
  return { runId, threadId };
}
const finished = (runId: string) => t.daemon.runtime.waitForRun(runId);
const inThread = (threadId: string, live: LiveMessage[]) => live.filter((item) => item.threadId === threadId);

describe("joining a reply", () => {
  test("text published before, during and after the request joins without a lost or repeated character", async () => {
    const { runId } = await startReply();
    const all = await join(hub().lastSeq);
    let sent = "";
    const say = (n: number) => { for (let i = 0; i < n; i++) { const word = `w${sent.length} é🙂 `; sent += word; turns[0]!.say(word); } };
    say(5);
    const joined = [all];
    for (let i = 0; i < 12; i++) {
      say(i % 3);
      joined.push(await join(i % 2 ? hub().lastSeq : undefined, () => { say(3); queueMicrotask(() => say(2)); }));
      say(i % 4);
    }
    for (const client of joined) {
      await client.settled();
      expect(Object.values(show(client.frames)).map((item) => item.text)).toEqual([sent]);
    }
    turns[0]!.end();
    expect((await finished(runId)).status).toBe("completed");
    for (const client of joined) { await client.settled(); expect(show(client.frames)).toEqual({}); }
  });

  test("several gaps in one reply, and tool calls between pieces of text", async () => {
    const { runId, threadId } = await startReply();
    const messageId = newId("message") as MessageId;
    const say = (delta: string) => hub().publish({ type: "message.delta", threadId, runId, messageId, delta });
    const tool = (id: string, status: ToolCall["status"]) => publishToolCall(hub(), { threadId, runId, messageId }, { id, tool: "shell", input: { id }, status });
    const steady = await join(hub().lastSeq);
    let flaky = await join(hub().lastSeq);
    const steps = [
      () => say("one "), () => say("two "), () => tool("a", "running"), () => say("three "), () => tool("b", "running"),
      () => tool("a", "succeeded"), () => say("four "), () => tool("b", "failed"), () => tool("c", "pending"), () => say("five"),
    ];
    for (let gap = 0; gap < steps.length; gap += 2) {
      const seq = hub().lastSeq;
      flaky.close();
      steps[gap]!();
      flaky = await join(seq);
      steps[gap + 1]!();
      await Promise.all([steady.settled(), flaky.settled()]);
      expect(show(flaky.frames)).toEqual(show(steady.frames));
    }
    expect(show(flaky.frames)[messageId]).toEqual({
      text: "one two three four five", calls: { a: "succeeded", b: "failed", c: "pending" },
      order: ["text:one two ", "tool:a", "text:three ", "tool:b", "text:four ", "tool:c", "text:five"],
    });
    turns[0]!.end();
    await finished(runId);
  });

  test("a direct-API run: text before tools, the tools, and the next text stay in one ordered live reply", async () => {
    const { runId, threadId } = await startReply();
    const steady = await join(hub().lastSeq);
    turns[0]!.say("Let me look.");
    turns[0]!.end({ toolCalls: [{ id: "toolu_1", name: "test_lookup", input: { q: "x" } }] });
    await until(() => turns.length === 2);
    turns[1]!.say("Found ");
    const late = await join();
    await until(() => late.live().length);
    turns[1]!.say("it.");
    await Promise.all([steady.settled(), late.settled()]);
    expect(show(late.frames)).toEqual(show(steady.frames));
    const live = inThread(threadId, late.live()[0]!);
    expect(live.map((item) => [item.text, item.tools.map((tool) => [tool.call.id, tool.at])])).toEqual([
      ["Let me look.\n\nFound ", [["toolu_1", 12]]],
    ]);
    expect(live[0]!.order).toEqual([{ text: 12 }, { tool: "toolu_1" }, { text: 8 }]);
    expect(live[0]!.tools[0]!.call).toMatchObject({ status: "succeeded", output: { found: "x" } });
    turns[1]!.end();
    await finished(runId);
    expect(t.daemon.runtime.liveMessages()).toEqual([]);
  });

  test.each(["completed", "failed", "cancelled"] as const)("a reply that ends (%s) during the gap is not brought back", async (status) => {
    const { runId, threadId } = await startReply();
    const before = await join(hub().lastSeq);
    turns[0]!.say("Partial ");
    await before.settled();
    const seq = before.seq();
    before.close();
    turns[0]!.say("answer");
    if (status === "completed") turns[0]!.end();
    else if (status === "failed") turns[0]!.fail(new Error("model down"));
    else await t.rpc("runs.cancel", { runId });
    expect((await finished(runId)).status).toBe(status);
    const after = await join(seq);
    if (status !== "failed") {
      const stored = await after.waitEvent("message.created", ({ message }) => message.runId === runId);
      expect(stored.message.content).toBe("Partial answer");
    }
    await after.settled();
    expect(inThread(threadId, after.live()[0]!)).toEqual([]);
    expect(show([...before.frames, ...after.frames.filter((f) => f.kind === "event")])).toEqual({});
  });
});

test("only subscribers to messages are sent live replies, one frame each", async () => {
  const stream = await openStream(t.url);
  await stream.waitFor((frame) => frame.kind === "hello");
  stream.send({ kind: "subscribe", topics: ["task"], sinceSeq: hub().lastSeq });
  stream.send({ kind: "rpc", request: { id: "after", method: "system.health", params: {} } });
  await stream.waitFor((frame) => frame.kind === "rpc_result");
  expect(stream.frames.filter((frame) => frame.kind === "event")).toEqual([]);
  stream.close();
});

test("a reply that another pod runs is left to that pod", async () => {
  const { runId, threadId } = await startReply();
  const { core } = t.daemon;
  const run = core.runs.get(runId)!;
  const get = core.runs.get.bind(core.runs);
  core.runs.get = ((id: string) => id === run.id ? { ...get(id)!, podId: newId("pod") } : get(id)) as typeof get;
  try {
    turns[0]!.say("elsewhere");
    expect(inThread(threadId, t.daemon.runtime.liveMessages())).toEqual([]);
  } finally {
    core.runs.get = get;
  }
  turns[0]!.end();
  await finished(runId);
});

test("a run with many large tool calls stays small to send: the newest keep their values, all keep their place", async () => {
  const { runId, threadId } = await startReply();
  const messageId = newId("message") as MessageId;
  const big = "x".repeat(16_000);
  for (let i = 0; i < 300; i++) {
    hub().publish({ type: "message.delta", threadId, runId, messageId, delta: "." });
    publishToolCall(hub(), { threadId, runId, messageId }, { id: `c${i}`, tool: "shell", input: { i }, output: big, status: "succeeded" });
  }
  const [live] = inThread(threadId, t.daemon.runtime.liveMessages());
  expect(live!.tools.map((tool) => [tool.call.id, tool.at])).toEqual(Array.from({ length: 300 }, (_, i) => [`c${i}`, i + 1]));
  expect(live!.tools.at(-1)!.call).toMatchObject({ input: { i: 299 }, output: big });
  expect(live!.tools[0]!.call).toMatchObject({ input: null, omitted: ["input", "output"] });
  expect(JSON.stringify(live).length).toBeLessThan(150_000);
  turns[0]!.end();
  await finished(runId);
});

