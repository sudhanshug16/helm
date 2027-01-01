import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { groupMessageParts, nowIso, timeline, toolGroupSummary, type MessageId, type ThreadId, type ThreadMessage, type ToolCall } from "@helm/protocol";
import { ToolGroup, Transcript } from "../components/chat";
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

function makeGroup(calls: ToolCall[]) {
  const blocks = groupMessageParts("g", calls.map((c) => ({ kind: "tool" as const, call: c })));
  return (blocks[0] as Extract<(typeof blocks)[number], { kind: "tools" }>).group;
}

describe("toolGroupSummary", () => {
  test("summarizes counts and quiet status suffixes in plain English", () => {
    expect(toolGroupSummary([call(1)])).toBe("1 step");
    expect(toolGroupSummary([call(1), call(2), call(3)])).toBe("3 steps");
    expect(toolGroupSummary([call(1, { status: "failed" })])).toBe("1 step · failed");
    expect(toolGroupSummary([call(1, { status: "running" })])).toBe("1 step · working");
    expect(toolGroupSummary([call(1, { status: "blocked" })])).toBe("1 step · not allowed");
    expect(toolGroupSummary([
      call(1, { status: "succeeded" }),
      call(2, { status: "failed" }),
      call(3, { status: "failed" }),
    ])).toBe("3 steps · 2 failed");
    expect(toolGroupSummary([
      call(1, { status: "running" }),
      call(2, { status: "blocked" }),
      call(3, { status: "failed" }),
    ])).toBe("3 steps · 1 working · 1 not allowed · 1 failed");
  });
});

describe("timeline grouping", () => {
  test("places a message's steps BEFORE the message they produced and merges preceding step-only turns", () => {
    const m1 = message(1, { content: "Audited the repo.", toolCalls: [call(1), call(2)] });
    const m2 = message(2, { content: "", toolCalls: [call(3)] });
    const m3 = message(3, { content: "   ", toolCalls: [call(4), call(5)] });
    const m4 = message(4, { content: "Ready to build.", toolCalls: [call(6)] });

    const grouped = timeline({ threadId, messages: [m1, m2, m3, m4] });
    expect(grouped.map((r) => r.kind)).toEqual(["tools", "message", "tools", "message"]);
    expect(grouped[0]?.kind === "tools" ? grouped[0].group.calls : []).toEqual([call(1), call(2)]);
    expect(grouped[2]?.kind === "tools" ? grouped[2].group.anchorIds : []).toEqual([m2.id, m3.id]);
    expect(grouped[2]?.kind === "tools" ? grouped[2].group.calls : []).toEqual([call(3), call(4), call(5), call(6)]);
  });

  test("groups standalone step-only messages between two conversational messages", () => {
    const ownerMsg = message(1, { authorType: "owner", authorName: "Owner", content: "Check PR" });
    const toolOnly = message(2, { content: "", toolCalls: [call(1), call(2)] });
    const reply = message(3, { content: "Looks good." });

    const grouped = timeline({ threadId, messages: [ownerMsg, toolOnly, reply] });
    expect(grouped.map((entry) => entry.kind)).toEqual(["message", "tools", "message"]);
    expect(grouped[1]?.kind === "tools" ? grouped[1].group.calls : []).toHaveLength(2);
  });
});

describe("ToolGroup", () => {
  test("collapsed by default: quiet borderless inline row with muted human verb summary", () => {
    const calls = [
      call(1, { tool: "acp.read", input: { Path: "/etc/secret" } }),
      call(2, { tool: "acp.execute", input: { title: "MCP Tool helm_task_comment", input: { Arguments: { task_id: "T-512" } } }, status: "failed", error: "denied" }),
    ];
    const html = renderToStaticMarkup(<ToolGroup group={makeGroup(calls)} between />);
    expect(html).toContain("2 steps · 1 failed");
    expect(html).toContain("Read, Commented on task");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-tool-calls-group="2"');
    expect(html).not.toContain("rounded-lg border bg-field");
    expect(html).toContain("h-6");
    expect(html).toContain("text-bad");
    expect(html).not.toContain("pill-ok");
    expect(html).not.toContain("pill-bad");
    expect(html).not.toContain("acp.read");
    expect(html).not.toContain("acp.execute");
  });

  test("expanded: shows human-readable verbs + clean details and opens single-step inspector immediately", () => {
    const multi = renderToStaticMarkup(<ToolGroup defaultExpanded group={makeGroup([
      call(1, { tool: "acp.read", input: { Path: "src/app.ts" } }),
      call(2, { tool: "acp.execute", input: { CommandLine: "bun test" }, status: "failed", error: "permission denied" }),
    ])} />);
    expect(multi).toContain('aria-expanded="true"');
    expect(multi).toContain(">Read</span>");
    expect(multi).toContain("src/app.ts");
    expect(multi).toContain(">Ran</span>");
    expect(multi).toContain("bun test");
    expect(multi).toContain(">failed</span>");
    expect(multi).toContain('data-tool-call="failed"');

    const single = renderToStaticMarkup(<ToolGroup defaultExpanded group={makeGroup([
      call(1, { tool: "helm.task.update", input: { title: "Short title" }, output: { ok: true } }),
    ])} />);
    expect(single).toContain(">Updated task</span>");
    expect(single).toContain("Short title");
    expect(single).toContain("Input");
    expect(single).toContain("Output");
  });

  test("Transcript renders grouped step rows BEFORE the reply they produced", () => {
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
    const html = renderToStaticMarkup(<Transcript threadId={threadId} />);
    const linkPos = html.indexOf("3 steps");
    const firstPos = html.indexOf("First reply");
    const secondPos = html.indexOf("Second reply");
    expect(linkPos).toBeGreaterThan(-1);
    expect(firstPos).toBeGreaterThan(linkPos);
    expect(secondPos).toBeGreaterThan(firstPos);
    expect(html).not.toContain("acp.execute");
  });
});
