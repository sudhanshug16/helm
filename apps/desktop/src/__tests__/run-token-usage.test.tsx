import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { nowIso, type AgentRun, type MessageId, type RunId, type ThreadId, type ThreadMessage, type ToolCall } from "@helm/protocol";
import { RunUsage, ThreadMessages } from "../components/ThreadMessages";
import { formatTokenCount, runTokenUsage } from "../lib/presentation";
import { useHelmStore, type HelmState } from "../store/useHelmStore";

const threadId = "thr_01TOKENTHREAD0000000000000" as ThreadId;
const runId = "run_01TOKENRUN000000000000000" as RunId;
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

const call = (id: string): ToolCall => ({ id, tool: "helm_browser_tabs", input: {}, status: "succeeded", startedAt: nowIso(), finishedAt: nowIso() });

function message(index: number, overrides: Partial<ThreadMessage> = {}): ThreadMessage {
  return {
    id: `msg_01TOKENMESSAGE0000000000${String(index).padStart(2, "0")}` as MessageId,
    threadId,
    authorType: "agent",
    authorId: "agt_orch",
    authorName: "Helm",
    content: `Reply ${index}`,
    attachments: [],
    toolCalls: [],
    createdAt: new Date(Date.UTC(2026, 11, 9, 10, 22, index)).toISOString(),
    ...overrides,
  } as ThreadMessage;
}

function run(overrides: Partial<AgentRun> = {}): AgentRun {
  return {
    id: runId, agentId: "agt_orch", threadId, podId: "pod_1", status: "completed", model: "claude-opus-5-5",
    inputTokens: 12_000, cachedTokens: 1_600_000, outputTokens: 2_100, estimatedCostUsd: 0, ...overrides,
  } as AgentRun;
}

describe("formatTokenCount", () => {
  test("formats compact, readable token counts", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(-5)).toBe("0");
    expect(formatTokenCount(Number.NaN)).toBe("0");
    expect(formatTokenCount(842)).toBe("842");
    expect(formatTokenCount(1000)).toBe("1k");
    expect(formatTokenCount(14_200)).toBe("14.2k");
    expect(formatTokenCount(14_249)).toBe("14.2k");
    expect(formatTokenCount(186_400)).toBe("186k");
    expect(formatTokenCount(999_960)).toBe("1M");
    expect(formatTokenCount(1_613_000)).toBe("1.6M");
    expect(formatTokenCount(867_000)).toBe("867k");
    expect(formatTokenCount(2_000_000_000)).toBe("2B");
  });

  test("runTokenUsage sums input, cache reads and output", () => {
    expect(runTokenUsage(run())).toEqual({ input: 12_000, cached: 1_600_000, output: 2_100, total: 1_614_100 });
  });
});

describe("RunUsage", () => {
  test("renders a quiet total with an input / cached / output / tools tooltip", () => {
    const html = renderToStaticMarkup(<RunUsage run={run()} toolCount={3} />);
    expect(html).toContain("data-run-usage");
    expect(html).toContain("text-2xs text-fg-3 tnum");
    expect(html).toContain("1.6M tok");
    expect(html).toContain('title="Input 12k · cached 1.6M · output 2.1k · 3 tool calls"');
  });

  test("stays hidden for live or empty runs", () => {
    expect(renderToStaticMarkup(<RunUsage run={run({ status: "running" })} />)).toBe("");
    expect(renderToStaticMarkup(<RunUsage run={run({ inputTokens: 0, cachedTokens: 0, outputTokens: 0 })} />)).toBe("");
    expect(renderToStaticMarkup(<RunUsage />)).toBe("");
  });

  test("ThreadMessages shows the readout once, on the run's last agent reply", () => {
    const owner = message(1, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Check Slack", runId });
    const first = message(2, { content: "Looking.", runId, toolCalls: [call("c1"), call("c2")] });
    const toolsOnly = message(3, { content: "", runId, toolCalls: [call("c3")] });
    const last = message(4, { content: "Sam said ship it.", runId });
    renderState({
      threads: [{ id: threadId, kind: "agent_main", roleId: "agt_orch", title: "Chat", status: "active", unreadCount: 0, createdAt: nowIso(), updatedAt: nowIso() } as never],
      messages: { [threadId]: [owner, first, toolsOnly, last] },
      streaming: {},
      runs: [run()],
      messageCursors: {},
    });
    const html = renderToStaticMarkup(<ThreadMessages threadId={threadId} />);
    expect(html.match(/data-run-usage/g)).toHaveLength(1);
    expect(html.indexOf("1.6M tok")).toBeGreaterThan(html.indexOf("Sam said ship it."));
    expect(html).toContain("3 tool calls\"");
  });
});
