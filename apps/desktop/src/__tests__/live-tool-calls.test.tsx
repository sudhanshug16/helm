import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { groupMessageParts, liveParts, newId, nowIso, type AgentId, type AgentRole, type AgentRun, type HelmStreamEvent, type MessageId, type RunId, type Thread, type ThreadId, type ThreadMessage, type ToolCall, helmAgentTemplate } from "@helm/protocol";
import { applyEvent, toLiveMessage, type HelmState, type StreamingMessage } from "../store/useHelmStore";
import {
  formatToolDuration, selectStreamSignal, ToolCallRow, ToolGroup, toolCallUnsettled, Transcript,
} from "../components/chat";
import { buildPointChatSnapshot } from "../lib/point-ask";
import { storeHarness } from "./helpers/store";

const HELM_ROLE = helmAgentTemplate();

const { initial, renderState } = storeHarness();

function receive(state: HelmState, event: HelmStreamEvent): HelmState {
  return { ...state, ...applyEvent(state, event) };
}

const orchestrator: AgentRole = { ...HELM_ROLE, id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const threadId = "thr_01LIVETOOLS00000000000000000" as ThreadId;
const runId = "run_01LIVETOOLS00000000000000000" as RunId;
const messageId = "msg_01LIVETOOLS00000000000000000" as MessageId;
const mainThread = {
  id: threadId, roleId: orchestrator.id, kind: "role_main", title: "Main", status: "active", unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
} as unknown as Thread;

function call(id: string, overrides: Partial<ToolCall> = {}): ToolCall {
  return { id, tool: "browser_click", input: { action: "click", selector: "#refund" }, status: "running", startedAt: "2026-12-12T10:00:00.000Z", ...overrides };
}

const delta = (text: string, id: MessageId = messageId): HelmStreamEvent => ({ type: "message.delta", threadId, runId, messageId: id, delta: text });
const tool = (toolCall: ToolCall, id: MessageId = messageId): HelmStreamEvent => ({ type: "message.tool_call", threadId, runId, messageId: id, toolCall });
const run = (status: AgentRun["status"]): AgentRun => ({ id: runId, threadId, agentId: orchestrator.id, status, startedAt: "2026-12-12T10:00:00.000Z" }) as unknown as AgentRun;

function persisted(overrides: Partial<ThreadMessage> = {}): ThreadMessage {
  return {
    id: messageId, threadId, authorType: "agent", authorId: orchestrator.id, authorName: orchestrator.name, runId,
    content: "", attachments: [], toolCalls: [], createdAt: "2026-12-12T10:00:05.000Z", ...overrides,
  } as ThreadMessage;
}

describe("useHelmStore: live tool calls", () => {
  test("a tool call before any text creates the stream; updates land in place without duplicating", () => {
    let state = receive(initial, tool(call("c1")));
    expect(state.streaming[messageId]).toMatchObject({ threadId, runId, text: "", segments: [{ kind: "tool", toolCallId: "c1" }] });
    expect(state.streaming[messageId]!.toolCalls.c1!.status).toBe("running");

    state = receive(state, tool(call("c2", { tool: "browser_snapshot" })));
    state = receive(state, tool(call("c1", { status: "succeeded", output: { ok: true }, finishedAt: "2026-12-12T10:00:01.000Z" })));
    state = receive(state, tool(call("c2", { tool: "browser_snapshot", status: "blocked", error: "owner-only" })));
    const stream = state.streaming[messageId]!;
    expect(stream.segments).toEqual([{ kind: "tool", toolCallId: "c1" }, { kind: "tool", toolCallId: "c2" }]);
    expect(stream.toolCalls.c1).toMatchObject({ status: "succeeded", output: { ok: true } });
    expect(stream.toolCalls.c2).toMatchObject({ status: "blocked", error: "owner-only" });
  });

  test("text and tools interleave in order; text stays concatenated for existing consumers", () => {
    let state = initial;
    for (const event of [
      delta("Let me "), delta("check."), tool(call("c1")), tool(call("c2")), tool(call("c1", { status: "succeeded" })),
      delta(" Found it."), delta(" Opening."), tool(call("c3")),
    ]) state = receive(state, event);
    const stream = state.streaming[messageId]!;
    expect(stream.text).toBe("Let me check. Found it. Opening.");
    expect(stream.segments).toEqual([
      { kind: "text", text: "Let me check." },
      { kind: "tool", toolCallId: "c1" },
      { kind: "tool", toolCallId: "c2" },
      { kind: "text", text: " Found it. Opening." },
      { kind: "tool", toolCallId: "c3" },
    ]);
    expect(groupMessageParts(messageId, liveParts(toLiveMessage(messageId, stream)), { live: true }).map((block) => block.kind === "part" && block.part.kind === "text" ? block.part.markdown : block.kind === "tools" ? block.group.calls.map((c) => `${c.id}:${c.status}`).join(",") : "")).toEqual([
      "Let me check.", "c1:succeeded,c2:running", "Found it. Opening.", "c3:running",
    ]);
  });

  test("message.created hands over to the persisted message; tool frames for persisted calls are ignored", () => {
    let state = receive(receive(initial, delta("Hi")), tool(call("c1")));
    state = receive(state, { type: "message.created", message: persisted({ content: "Hi", toolCalls: [call("c1", { status: "succeeded" })] }) });
    expect(state.streaming[messageId]).toBeUndefined();
    // A late frame for a call the transcript already carries must not resurrect a live row.
    state = receive(state, tool(call("c1", { status: "succeeded" })));
    expect(state.streaming).toEqual({});
  });

  test("direct-API turns: tools streamed after their commentary was finalized clear once the final reply persists them", () => {
    const commentary = messageId;
    const answer = "msg_01LIVETOOLSANSWER000000000000" as MessageId;
    let state = receive(initial, delta("Let me look.", commentary));
    state = receive(state, { type: "message.created", message: persisted({ content: "Let me look." }) });
    state = receive(state, tool(call("c1"), commentary));
    expect(state.streaming[commentary]?.segments).toEqual([{ kind: "tool", toolCallId: "c1" }]);
    state = receive(state, tool(call("c1", { status: "succeeded" }), commentary));
    state = receive(state, delta("Done.", answer));
    expect(Object.keys(state.streaming)).toEqual([commentary, answer]);
    state = receive(state, { type: "message.created", message: persisted({ id: answer, content: "Done.", toolCalls: [call("c1", { status: "succeeded" })] }) });
    expect(state.streaming).toEqual({});
  });

  test("a run reaching a terminal status via run.updated clears its orphaned live rows (and only those)", () => {
    const otherRun = "run_01OTHERRUN0000000000000000000" as RunId;
    let state = receive(initial, tool(call("c1")));
    state = receive(state, { type: "message.tool_call", threadId, runId: otherRun, messageId: "msg_other" as MessageId, toolCall: call("c9") });
    state = receive(state, { type: "run.updated", run: run("waiting_input") });
    expect(Object.keys(state.streaming)).toHaveLength(2);
    state = receive(state, { type: "run.updated", run: run("cancelled") });
    expect(Object.keys(state.streaming)).toEqual(["msg_other"]);
    // A straggling frame for the cancelled run stays dropped.
    state = receive(state, tool(call("c1", { status: "failed" })));
    expect(state.streaming[messageId]).toBeUndefined();
  });

  test("a cancelled run's persisted tool-only reply replaces its live rows once, with no duplicate and nothing hidden", () => {
    let state = receive(initial, tool(call("c1")));
    state = receive(state, tool(call("c1", { status: "succeeded" })));
    state = receive(state, tool(call("c2")));
    // Stop: the run goes cancelled first (live rows cleared) and the salvaged reply arrives after.
    state = receive(state, { type: "run.finished", run: run("cancelled") });
    expect(state.streaming).toEqual({});
    const salvaged = persisted({
      content: "",
      toolCalls: [call("c1", { status: "succeeded" }), call("c2", { status: "failed", error: "Cancelled: the run was stopped before this call finished." })],
    });
    state = receive(state, { type: "message.created", message: salvaged });
    expect(state.messages[threadId]).toHaveLength(1);
    expect(state.streaming).toEqual({});
    // A straggling live frame for an already persisted call does not bring back a second row.
    state = receive(state, tool(call("c2", { status: "running" })));
    expect(state.streaming).toEqual({});
    expect(receive(state, { type: "message.created", message: salvaged }).messages[threadId]).toHaveLength(1);

    renderState({ roles: [orchestrator], threads: [mainThread], runs: [run("cancelled")], messageCursors: {}, streaming: {}, messages: state.messages });
    const html = renderToStaticMarkup(<Transcript threadId={threadId} />);
    expect(html).toContain('data-tool-calls-group="2"');
    expect(html).toContain("2 steps · 1 failed");
    expect(html).not.toContain("data-live-tool-feed");
  });

  test("selectStreamSignal changes as live tool calls appear, change status and gain output", () => {
    const signal = (state: HelmState) => selectStreamSignal(threadId)(state);
    let state = receive(initial, tool(call("c1")));
    const started = signal(state);
    expect(started).toBeGreaterThan(0);
    state = receive(state, tool(call("c1", { status: "blocked" })));
    const blocked = signal(state);
    expect(blocked).not.toBe(started);
    state = receive(state, tool(call("c1", { status: "succeeded", output: "x".repeat(120) })));
    expect(signal(state)).toBeGreaterThan(blocked + 100);
    state = receive(state, tool(call("c2")));
    expect(signal(state)).not.toBe(signal(receive(state, tool(call("c2", { status: "failed", error: "boom" })))));
  });
});

describe("ThreadMessages: live tool feed while streaming", () => {
  const renderStream = (stream: StreamingMessage) => {
    renderState({ roles: [orchestrator], threads: [mainThread], runs: [run("running")], messageCursors: {}, messages: { [threadId]: [] }, streaming: { [messageId]: stream } });
    return renderToStaticMarkup(<Transcript threadId={threadId} />);
  };
  const streamOf = (events: HelmStreamEvent[]) => events.reduce(receive, initial).streaming[messageId]!;

  test("tool calls before any text render immediately visible (no Thinking… hiding them, not collapsed)", () => {
    const html = renderStream(streamOf([tool(call("c1"))]));
    expect(html).toContain('data-live-tool-feed="1"');
    expect(html).toContain('data-live-tool-call="c1"');
    expect(html).toContain("browser_click");
    expect(html).toContain("action: click, selector: #refund");
    expect(html).not.toContain("data-thinking");
    expect(html).not.toContain("data-tool-calls-group"); // not behind the collapsed history chip
    expect(html).not.toContain("streaming-caret");
    expect(html).toContain('aria-expanded="false"'); // each row toggles its inspector
  });

  test("status updates live: running → succeeded / blocked / failed", () => {
    const running = renderStream(streamOf([tool(call("c1"))]));
    expect(running).toContain('data-tool-call="running"');
    expect(running).toContain("lucide-loader-circle animate-spin");

    const done = renderStream(streamOf([tool(call("c1")), tool(call("c1", { status: "succeeded", finishedAt: "2026-12-12T10:00:02.500Z" }))]));
    expect(done).toContain('data-tool-call="succeeded"');
    expect(done).toContain("bg-ok/80");
    expect(done).toContain(">2s</span>");
    // All tools settled and no text yet: a subtle Thinking… follows the feed.
    expect(done).toContain("data-thinking");

    const blocked = renderStream(streamOf([tool(call("c1", { status: "blocked", error: "owner-only", finishedAt: nowIso() }))]));
    expect(blocked).toContain('data-tool-call="blocked"');
    expect(blocked).toContain("not allowed");
    expect(blocked).toContain("bg-warn");

    const failed = renderStream(streamOf([tool(call("c1", { status: "failed", error: "selector not found", finishedAt: "2026-12-12T10:00:00.400Z" }))]));
    expect(failed).toContain('data-tool-call="failed"');
    expect(failed).toContain(">failed</span>");
    expect(failed).toContain("bg-bad");
  });

  test("text → tools → text interleaves in order, caret only on the last text block when nothing is running", () => {
    const html = renderStream(streamOf([
      delta("Checking the order."), tool(call("c1", { status: "succeeded" })), tool(call("c2", { tool: "browser_snapshot", status: "succeeded" })), delta("Found it."),
    ]));
    const first = html.indexOf("Checking the order.");
    const feed = html.indexOf('data-live-tool-feed="2"');
    const second = html.indexOf("Found it.");
    expect(first).toBeGreaterThan(-1);
    expect(feed).toBeGreaterThan(first);
    expect(second).toBeGreaterThan(feed);
    expect(html.split("streaming-caret")).toHaveLength(2);
    expect(html.lastIndexOf("streaming-caret")).toBeGreaterThan(feed);
    expect(html).not.toContain("data-thinking");

    const busy = renderStream(streamOf([delta("Checking."), tool(call("c1"))]));
    expect(busy).not.toContain("streaming-caret");
    expect(busy).not.toContain("data-thinking");
  });

  test("clicking a live row opens its inspector mid-run (Input now; Output / Error as they arrive)", () => {
    const running = renderToStaticMarkup(<ToolCallRow live defaultOpen call={call("c1")} />);
    expect(running).toContain('aria-expanded="true"');
    expect(running).toContain("Input");
    expect(running).toContain("#refund");
    expect(running).not.toContain(">Output<");
    const failed = renderToStaticMarkup(<ToolCallRow live defaultOpen call={call("c1", { status: "failed", output: { tried: 3 }, error: "selector not found" })} />);
    expect(failed).toContain(">Output<");
    expect(failed).toContain(">Error<");
    expect(failed).toContain("selector not found");
  });

  test("ToolGroup, toolCallUnsettled and formatToolDuration", () => {
    expect(renderToStaticMarkup(<ToolGroup group={{ key: "empty", calls: [], steps: [], messageIds: [], anchorIds: [], summary: "", verbSummary: "", routine: true, live: true }} />)).toBe("");
    expect(toolCallUnsettled(call("a"))).toBe(true);
    expect(toolCallUnsettled(call("a", { status: "pending" }))).toBe(true);
    expect(toolCallUnsettled(call("a", { status: "blocked", error: "owner-only", finishedAt: nowIso() }))).toBe(false);
    expect(toolCallUnsettled(call("a", { status: "succeeded" }))).toBe(false);
    expect(formatToolDuration(850)).toBe("850ms");
    expect(formatToolDuration(4200)).toBe("4s");
    expect(formatToolDuration(72_000)).toBe("1m 12s");
    expect(formatToolDuration(2 * 3_600_000 + 5 * 60_000)).toBe("2h 5m");
    expect(formatToolDuration(Number.NaN)).toBe("");
  });
});

describe("Point & Ask: live tool status", () => {
  test("a running live tool call drives the popover status before any text streams", () => {
    let state = receive({ ...initial, runs: [run("running")] }, tool(call("c1")));
    const snapshot = buildPointChatSnapshot({ state, sessionId: "pt_1", threadId });
    expect(snapshot).toMatchObject({ phase: "working", status: "Clicking…" });
    state = receive(state, tool(call("c1", { status: "succeeded" })));
    expect(buildPointChatSnapshot({ state, sessionId: "pt_1", threadId }).status).toBe("Thinking…");
    state = receive(state, delta("Refunded."));
    expect(buildPointChatSnapshot({ state, sessionId: "pt_1", threadId }).status).toBeUndefined();
  });
});
