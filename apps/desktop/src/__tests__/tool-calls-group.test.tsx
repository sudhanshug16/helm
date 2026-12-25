import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { nowIso, type MessageId, type ThreadId, type ThreadMessage, type ToolCall } from "@helm/protocol";
import { groupTranscriptItems, ThreadMessages, ToolCallsGroup, toolCallsSummary } from "../components/ThreadMessages";
import { storeHarness } from "./helpers/store";

const threadId = "thr_01TESTTHREAD00000000000000" as ThreadId;
const { renderState } = storeHarness();

function call(index: number, overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: `call_${index}`,
    tool: overrides.tool ?? "acp.execute",
    input: overrides.input ?? { CommandLine: `echo ${index}` },
    output: overrides.output,
    error: overrides.error,
    status: overrides.status ?? "succeeded",
    startedAt: overrides.startedAt ?? "2026-12-09T10:22:00.000Z",
    finishedAt: overrides.finishedAt ?? "2026-12-09T10:22:01.000Z",
  };
}

function message(index: number, overrides: Partial<ThreadMessage> = {}): ThreadMessage {
  return {
    id: `msg_01TESTMESSAGE00000000000${String(index).padStart(2, "0")}` as MessageId,
    threadId,
    authorType: overrides.authorType ?? "agent",
    authorId: overrides.authorId ?? "agt_orch",
    authorName: overrides.authorName ?? "Orchestrator",
    content: overrides.content ?? `Message ${index}`,
    attachments: overrides.attachments ?? [],
    toolCalls: overrides.toolCalls ?? [],
    createdAt: overrides.createdAt ?? new Date(Date.UTC(2026, 11, 9, 10, 22, index)).toISOString(),
  };
}

describe("toolCallsSummary", () => {
  test("summarizes counts and quiet status suffixes without shouting", () => {
    expect(toolCallsSummary([call(1)])).toBe("1 tool call");
    expect(toolCallsSummary([call(1), call(2), call(3)])).toBe("3 tool calls");
    expect(toolCallsSummary([call(1, { status: "failed" })])).toBe("1 tool call · failed");
    expect(toolCallsSummary([call(1, { status: "running" })])).toBe("1 tool call · running");
    expect(toolCallsSummary([call(1, { status: "blocked" })])).toBe("1 tool call · needs decision");
    expect(toolCallsSummary([
      call(1, { status: "succeeded" }),
      call(2, { status: "failed" }),
      call(3, { status: "failed" }),
    ])).toBe("3 tool calls · 2 failed");
    expect(toolCallsSummary([
      call(1, { status: "running" }),
      call(2, { status: "blocked" }),
      call(3, { status: "failed" }),
    ])).toBe("3 tool calls · 1 running · 1 needs decision · 1 failed");
  });
});

describe("groupTranscriptItems", () => {
  test("places a message's tool calls BEFORE the message they produced and merges preceding tool-only turns", () => {
    const m1 = message(1, { content: "Audited the repo.", toolCalls: [call(1), call(2)] });
    const m2 = message(2, { content: "", toolCalls: [call(3)] });
    const m3 = message(3, { content: "   ", toolCalls: [call(4), call(5)] });
    const m4 = message(4, { content: "Ready to build.", toolCalls: [call(6)] });

    const grouped = groupTranscriptItems([m1, m2, m3, m4]);
    expect(grouped).toHaveLength(4);
    expect(grouped[0]).toEqual({
      kind: "tools",
      key: `${m1.id}:tools`,
      anchorIds: [],
      calls: [call(1), call(2)],
      sources: [m1, m1],
    });
    expect(grouped[1]).toEqual({ kind: "message", message: m1 });
    expect(grouped[2]).toEqual({
      kind: "tools",
      key: m2.id,
      anchorIds: [m2.id, m3.id],
      calls: [call(3), call(4), call(5), call(6)],
      sources: [m2, m3, m3, m4],
    });
    expect(grouped[3]).toEqual({ kind: "message", message: m4 });
  });

  test("groups standalone tool-only messages between two conversational messages", () => {
    const ownerMsg = message(1, { authorType: "owner", authorName: "Owner", content: "Check PR" });
    const toolOnly = message(2, { content: "", toolCalls: [call(1), call(2)] });
    const reply = message(3, { content: "Looks good." });

    const grouped = groupTranscriptItems([ownerMsg, toolOnly, reply]);
    expect(grouped.map((entry) => entry.kind)).toEqual(["message", "tools", "message"]);
    expect(grouped[1]?.kind === "tools" ? grouped[1].calls : []).toHaveLength(2);
  });
});

describe("ToolCallsGroup", () => {
  test("collapsed by default: quiet borderless inline row with muted human verb summary", () => {
    const calls = [
      call(1, { tool: "acp.read", input: { Path: "/etc/secret" } }),
      call(2, { tool: "acp.execute", input: { title: "MCP Tool helm_task_comment", input: { Arguments: { task_id: "T-512" } } }, status: "failed", error: "denied" }),
    ];
    const html = renderToStaticMarkup(<ToolCallsGroup calls={calls} between />);
    expect(html).toContain("2 tool calls · 1 failed");
    expect(html).toContain("Read, Commented on task");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-tool-calls-group="2"');
    // Quiet borderless row (no chunky bordered chip).
    expect(html).not.toContain("rounded-lg border bg-field");
    expect(html).toContain("h-6");
    expect(html).toContain("text-bad");
    expect(html).not.toContain("pill-ok");
    expect(html).not.toContain("pill-bad");
    expect(html).not.toContain("acp.read");
    expect(html).not.toContain("acp.execute");
  });

  test("expanded: shows human-readable verbs + clean details and opens single-call inspector immediately", () => {
    const multi = renderToStaticMarkup(<ToolCallsGroup defaultExpanded calls={[
      call(1, { tool: "acp.read", input: { Path: "src/app.ts" } }),
      call(2, { tool: "acp.execute", input: { CommandLine: "bun test" }, status: "failed", error: "permission denied" }),
    ]} />);
    expect(multi).toContain('aria-expanded="true"');
    expect(multi).toContain(">Read</span>");
    expect(multi).toContain("src/app.ts");
    expect(multi).toContain(">Ran</span>");
    expect(multi).toContain("bun test");
    expect(multi).toContain(">failed</span>");
    expect(multi).toContain('data-tool-call="failed"');

    const single = renderToStaticMarkup(<ToolCallsGroup defaultExpanded calls={[
      call(1, { tool: "helm.task.update", input: { title: "Short title" }, output: { ok: true } }),
    ]} />);
    expect(single).toContain(">Updated task</span>");
    expect(single).toContain("Short title");
    expect(single).toContain("Input");
    expect(single).toContain("Output");
  });

  test("ThreadMessages renders grouped tool-call rows BEFORE the reply they produced", () => {
    const m1 = message(1, { content: "First reply", toolCalls: [call(1), call(2), call(3)] });
    const m2 = message(2, { content: "Second reply", toolCalls: [] });
    renderState({
      threads: [{
        id: threadId, kind: "agent_main", roleId: "agt_orch", title: "Orchestrator",
        status: "active", unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso(),
      } as never],
      messages: { [threadId]: [m1, m2] },
      streaming: {},
      runs: [],
      messageCursors: {},
    });
    const html = renderToStaticMarkup(<ThreadMessages threadId={threadId} />);
    const linkPos = html.indexOf("3 tool calls");
    const firstPos = html.indexOf("First reply");
    const secondPos = html.indexOf("Second reply");
    expect(linkPos).toBeGreaterThan(-1);
    expect(firstPos).toBeGreaterThan(linkPos);
    expect(secondPos).toBeGreaterThan(firstPos);
    expect(html).not.toContain("acp.execute");
  });
});
