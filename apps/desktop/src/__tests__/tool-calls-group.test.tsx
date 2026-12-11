import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { nowIso, type MessageId, type ThreadId, type ThreadMessage, type ToolCall } from "@helm/protocol";
import { groupTranscriptItems, ThreadMessages, ToolCallsGroup, toolCallsSummary } from "../components/ThreadMessages";
import { useHelmStore, type HelmState } from "../store/useHelmStore";

const threadId = "thr_01TESTTHREAD00000000000000" as ThreadId;
const serverState = useHelmStore.getInitialState();
const initialState: HelmState = { ...serverState };

afterEach(() => {
  Object.assign(serverState, initialState);
  useHelmStore.setState(initialState, true);
});

function renderState(patch: Partial<HelmState>) {
  Object.assign(serverState, patch);
  useHelmStore.setState(patch);
}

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
  test("places a message's tool calls between messages and merges consecutive tool-only turns", () => {
    const m1 = message(1, { content: "Audited the repo.", toolCalls: [call(1), call(2)] });
    const m2 = message(2, { content: "", toolCalls: [call(3)] });
    const m3 = message(3, { content: "   ", toolCalls: [call(4), call(5)] });
    const m4 = message(4, { content: "Ready to build.", toolCalls: [] });

    const grouped = groupTranscriptItems([m1, m2, m3, m4]);
    expect(grouped).toHaveLength(3);
    expect(grouped[0]).toEqual({ kind: "message", message: m1 });
    expect(grouped[1]).toEqual({
      kind: "tools",
      key: `${m1.id}:tools`,
      anchorIds: [m2.id, m3.id],
      calls: [call(1), call(2), call(3), call(4), call(5)],
    });
    expect(grouped[2]).toEqual({ kind: "message", message: m4 });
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
  test("collapsed by default: one calm disclosure chip, no bright pill badges, hides individual calls", () => {
    const calls = [
      call(1, { tool: "acp.read", input: { Path: "/etc/secret" } }),
      call(2, { tool: "acp.execute", status: "failed", error: "denied" }),
    ];
    const html = renderToStaticMarkup(<ToolCallsGroup calls={calls} between />);
    expect(html).toContain("2 tool calls · 1 failed");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-tool-calls-group="2"');
    expect(html).toMatch(/<button type="button" aria-expanded="false" class="[^"]*rounded-lg border/);
    expect(html).toContain("text-bad"); // the wrench glyph flags the failure quietly
    expect(html).not.toContain("pill-ok");
    expect(html).not.toContain("pill-bad");
    expect(html).not.toContain("acp.read");
    expect(html).not.toContain("acp.execute");
  });

  test("expanded: shows quiet list of tool calls and opens single-call details immediately", () => {
    const multi = renderToStaticMarkup(<ToolCallsGroup defaultExpanded calls={[
      call(1, { tool: "acp.read", input: { Path: "src/app.ts" } }),
      call(2, { tool: "acp.execute", status: "failed", error: "permission denied" }),
    ]} />);
    expect(multi).toContain('aria-expanded="true"');
    expect(multi).toContain("acp.read");
    expect(multi).toContain("src/app.ts");
    expect(multi).toContain("acp.execute");
    expect(multi).toContain(">failed</span>");
    expect(multi).toContain('data-tool-call="failed"');

    const single = renderToStaticMarkup(<ToolCallsGroup defaultExpanded calls={[
      call(1, { tool: "helm.task.update", input: { title: "Short title" }, output: { ok: true } }),
    ]} />);
    expect(single).toContain("helm.task.update");
    expect(single).toContain("Short title");
    expect(single).toContain("Input");
    expect(single).toContain("Output");
  });

  test("ThreadMessages renders grouped tool-call links between messages", () => {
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
    const firstPos = html.indexOf("First reply");
    const linkPos = html.indexOf("3 tool calls");
    const secondPos = html.indexOf("Second reply");
    expect(firstPos).toBeGreaterThan(-1);
    expect(linkPos).toBeGreaterThan(firstPos);
    expect(secondPos).toBeGreaterThan(linkPos);
    expect(html).not.toContain("acp.execute");
  });
});
