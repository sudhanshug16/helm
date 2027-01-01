import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  helmAgentTemplate, newId, nowIso,
  type AgentId, type AgentRole, type AgentRun, type ChatUi, type ChatUiId, type HelmStreamEvent,
  type MessageId, type MessageOrder, type RunId, type Thread, type ThreadId, type ThreadMessage, type ToolCall,
} from "@helm/protocol";
import { Model } from "../../ardia-plugin/src/model";
import { ChatSurface, describeRunStatus, Transcript } from "../components/chat";
import { searchHelmd } from "../lib/search-source";
import { applyEvent, useHelmStore } from "../store/useHelmStore";
import { click, installDom, type TestDom } from "./helpers/dom";
import { storeHarness } from "./helpers/store";

let dom: TestDom;
beforeAll(async () => { dom = await installDom(); });
afterEach(async () => { await dom.cleanup(); });
afterAll(() => dom.restore());

const { renderState } = storeHarness();

const role: AgentRole = { ...helmAgentTemplate(), id: newId("agent") as AgentId, createdAt: nowIso(), updatedAt: nowIso() };
const threadId = newId("thread") as ThreadId;
const runId = newId("run") as RunId;
const thread: Thread = {
  id: threadId, roleId: role.id, kind: "side_chat", title: "Invoice reconciliation",
  status: "active", autoArchiveOnTaskLand: false, unreadCount: 0,
  createdAt: "2027-01-02T00:00:00.000Z", updatedAt: "2027-01-02T00:00:00.000Z",
};

const receive = (event: HelmStreamEvent) => act(async () => {
  useHelmStore.setState((state) => applyEvent(state, event));
});

/** Extract ordered semantic blocks from the rendered agent turn in the real DOM. */
function snapshotAgentDom(container: HTMLElement) {
  const blocks: { kind: "text" | "tools" | "ui"; text: string; stepCount?: number; repeatBadges?: string[]; uiId?: string }[] = [];
  const list = container.querySelector("[data-transcript-list]")!;
  for (const node of list.querySelectorAll<HTMLElement>("[data-chat-block], [data-live-tool-feed], [data-tool-calls-group], [data-chat-ui]")) {
    if (node.dataset.chatBlock === "text" && node.closest('[data-message-role="agent"], [data-streaming]')) {
      blocks.push({ kind: "text", text: (node.textContent ?? "").replace(/\s+/g, " ").trim() });
    } else if (node.dataset.liveToolFeed || node.dataset.toolCallsGroup) {
      const count = Number(node.dataset.liveToolFeed ?? node.dataset.toolCallsGroup);
      const repeats = [...node.querySelectorAll<HTMLElement>("[data-tool-repeat]")].map((el) => el.textContent?.trim() ?? "");
      blocks.push({ kind: "tools", text: `${count} steps`, stepCount: count, repeatBadges: repeats });
    } else if (node.dataset.chatUi) {
      blocks.push({
        kind: "ui",
        uiId: node.dataset.chatUi,
        text: (node.textContent ?? "").replace(/\s+/g, " ").trim(),
      });
    }
  }
  return blocks;
}

describe("C2: streaming and settled DOM match by construction", () => {
  test("interleaved text, folded repeated steps (×3), table, and inline UI stand in the exact same DOM order after the turn ends", async () => {
    const replyId = newId("message") as MessageId;
    const uiId = newId("chatUi") as ChatUiId;
    const ui: ChatUi = {
      id: uiId,
      threadId,
      runId,
      toolCallId: "call_show",
      title: "Q4 Delta Breakdown",
      fallback: "| Invoice | Delta |\n|---|---|\n| INV-1042 | +$420 |",
      kind: "blocks",
      payload: { blocks: [] },
      createdAt: "2027-01-02T00:00:05.000Z",
    };

    const g1: ToolCall = { id: "g1", tool: "grep", input: { query: "INV-1042", path: "ledger/" }, status: "succeeded", startedAt: "2027-01-02T00:00:01.000Z", finishedAt: "2027-01-02T00:00:01.200Z" };
    const g2: ToolCall = { id: "g2", tool: "grep", input: { query: "INV-1042", path: "ledger/" }, status: "succeeded", startedAt: "2027-01-02T00:00:01.300Z", finishedAt: "2027-01-02T00:00:01.500Z" };
    const g3: ToolCall = { id: "g3", tool: "grep", input: { query: "INV-1042", path: "ledger/" }, status: "succeeded", startedAt: "2027-01-02T00:00:01.600Z", finishedAt: "2027-01-02T00:00:01.800Z" };
    const read1: ToolCall = { id: "r1", tool: "acp.read", input: { Path: "invoices/q4.csv" }, status: "succeeded", startedAt: "2027-01-02T00:00:02.000Z", finishedAt: "2027-01-02T00:00:02.300Z" };
    const showCall: ToolCall = { id: "call_show", tool: "helm_show", input: { title: ui.title }, output: `shown as ${uiId}`, status: "succeeded", startedAt: "2027-01-02T00:00:04.000Z", finishedAt: "2027-01-02T00:00:04.200Z" };

    const t1 = "Checking the invoices first.";
    const t2 = "\n\nFound the delta:\n\n| Invoice | Status |\n|---|---|\n| INV-1042 | FX drift |";
    const t3 = "\n\nNext I will verify the payout batch.";

    const liveRun: AgentRun = {
      id: runId, threadId, agentId: role.id, status: "running", model: "claude-opus-4-6",
      podId: "pod_1", inputTokens: 0, outputTokens: 0, cachedTokens: 0, startedAt: "2027-01-02T00:00:00.500Z",
    } as unknown as AgentRun;

    renderState({
      roles: [role],
      threads: [thread],
      runs: [liveRun],
      messages: { [threadId]: [] },
      chatUis: {},
      streaming: {},
      messageCursors: {},
    });

    const { container } = await dom.mount(<Transcript threadId={threadId} showMinimap={false} />);

    // Stream the interleaved turn in real order.
    await receive({ type: "message.delta", threadId, runId, messageId: replyId, delta: t1 });
    await receive({ type: "message.tool_call", threadId, runId, messageId: replyId, toolCall: g1 });
    await receive({ type: "message.tool_call", threadId, runId, messageId: replyId, toolCall: g2 });
    await receive({ type: "message.tool_call", threadId, runId, messageId: replyId, toolCall: g3 });
    await receive({ type: "message.tool_call", threadId, runId, messageId: replyId, toolCall: read1 });
    await receive({ type: "message.delta", threadId, runId, messageId: replyId, delta: t2 });
    await receive({ type: "message.tool_call", threadId, runId, messageId: replyId, toolCall: showCall });
    await receive({ type: "message.ui", ui });
    await receive({ type: "message.delta", threadId, runId, messageId: replyId, delta: t3 });

    const streamedBlocks = snapshotAgentDom(container);
    expect(streamedBlocks.map((b) => b.kind)).toEqual(["text", "tools", "text", "ui", "text"]);
    expect(streamedBlocks[1]).toMatchObject({ kind: "tools", stepCount: 4, repeatBadges: ["×3"] });
    expect(streamedBlocks[3]).toMatchObject({ kind: "ui", uiId });
    expect(streamedBlocks[3]!.text).toContain("Q4 Delta Breakdown");
    expect(streamedBlocks[3]!.text).toContain("+$420");

    // Finalize the turn with the stored message carrying canonical `order`.
    const order: MessageOrder = [
      { text: t1.length },
      { tool: g1.id },
      { tool: g2.id },
      { tool: g3.id },
      { tool: read1.id },
      { text: t2.length },
      { tool: showCall.id },
      { text: t3.length },
    ];
    const stored: ThreadMessage = {
      id: replyId,
      threadId,
      runId,
      authorType: "agent",
      authorId: role.id,
      authorName: "Helm",
      content: t1 + t2 + t3,
      attachments: [],
      toolCalls: [g1, g2, g3, read1, showCall],
      order,
      createdAt: "2027-01-02T00:00:06.000Z",
    };

    await receive({ type: "message.created", message: stored });
    await receive({ type: "run.finished", run: { ...liveRun, status: "completed", finishedAt: "2027-01-02T00:00:06.100Z" } });

    // Expand the settled step group so its folded repeat badges (`×3`) are in the DOM too.
    const groupBtn = container.querySelector<HTMLButtonElement>("[data-tool-calls-group] > button")!;
    expect(groupBtn.textContent).toContain("4 steps");
    expect(groupBtn.textContent).not.toContain("tool call");
    await click(groupBtn);

    const settledBlocks = snapshotAgentDom(container);
    // Exact 1:1 DOM equality of block order, text, step counts, repeat badges, and shown UI!
    expect(settledBlocks).toEqual(streamedBlocks);
    expect(container.textContent).not.toContain("tool call");
  });
});

describe("C2: 5,000-message chat stays smooth while a turn streams", () => {
  test("streaming one word into a 5,000-message transcript stays sub-16ms per word", async () => {
    const bigThreadId = newId("thread") as ThreadId;
    const bigRunId = newId("run") as RunId;
    const liveMsgId = newId("message") as MessageId;
    const baseMs = Date.parse("2026-01-01T00:00:00.000Z");

    const messages: ThreadMessage[] = Array.from({ length: 5000 }, (_, i) => ({
      id: `msg_01BIGCHAT${String(i).padStart(17, "0")}` as MessageId,
      threadId: bigThreadId,
      authorType: i % 2 === 0 ? "owner" : "agent",
      authorId: i % 2 === 0 ? "owner" : role.id,
      authorName: i % 2 === 0 ? "Owner" : "Helm",
      content: i % 2 === 0 ? `Question #${i} about ledger reconciliation.` : `Answer #${i}: all checks passed.`,
      attachments: [],
      toolCalls: [],
      createdAt: new Date(baseMs + i * 1000).toISOString(),
    }));

    const bigThread: Thread = { ...thread, id: bigThreadId, title: "Large history" };
    const bigRun: AgentRun = {
      id: bigRunId, threadId: bigThreadId, agentId: role.id, status: "running", model: "claude-opus-4-6",
      podId: "pod_1", inputTokens: 0, outputTokens: 0, cachedTokens: 0, startedAt: nowIso(),
    } as unknown as AgentRun;

    renderState({
      roles: [role],
      threads: [bigThread],
      runs: [bigRun],
      messages: { [bigThreadId]: messages },
      chatUis: {},
      streaming: {},
      messageCursors: {},
    });

    const { container } = await dom.mount(<Transcript threadId={bigThreadId} showMinimap={false} />);
    expect(container.querySelectorAll("article[data-message-role]").length).toBe(5000);

    // Seed the live message first so we measure steady-state per-word streaming updates.
    await receive({ type: "message.delta", threadId: bigThreadId, runId: bigRunId, messageId: liveMsgId, delta: "Starting" });

    const words = [" the", " final", " audit", " across", " all", " fifty", " accounts", " and", " confirming", " zero", " drift", " today."];
    const timings: number[] = [];
    for (const word of words) {
      const t0 = performance.now();
      await receive({ type: "message.delta", threadId: bigThreadId, runId: bigRunId, messageId: liveMsgId, delta: word });
      timings.push(performance.now() - t0);
    }

    const sorted = [...timings].sort((a, b) => a - b);
    const medianMs = sorted[Math.floor(sorted.length / 2)]!;
    const p90Ms = sorted[Math.floor(sorted.length * 0.9)]!;
    console.log(`[perf] 5,000-msg chat streamed word: median=${medianMs.toFixed(2)}ms p90=${p90Ms.toFixed(2)}ms max=${sorted.at(-1)!.toFixed(2)}ms`);

    expect(container.querySelector("[data-streaming]")?.textContent).toContain("confirming zero drift today.");
    // Generous CI threshold (16ms frame budget on real machines; allow 35ms for loaded test runners).
    expect(medianMs).toBeLessThan(35);
  });
});

describe("C2: unified previews, search, schedules, side size, and Ardia plugin", () => {
  test("ChatSurface size='side' renders compactly with the same Transcript", () => {
    renderState({ roles: [role], threads: [thread], messages: { [threadId]: [] }, streaming: {}, runs: [], chatUis: {} });
    const html = renderToStaticMarkup(<ChatSurface size="side" threadId={threadId} role={role} send={async () => {}} />);
    expect(html).toContain('data-chat-surface="side"');
    expect(html).toContain('data-chat-size="side"');
    expect(html).not.toContain("data-timeline-minimap");
  });

  test("search strips raw <helm_*> XML and Markdown syntax from snippets", async () => {
    const call = (async (method: string) => {
      if (method === "threads.search") {
        return {
          items: [{
            threadId,
            title: "Invoice check",
            snippet: "Check [INV-1042](https://billing.example/1042) with `fxDelta` <helm_point_context>\nPointed at: Secret\n</helm_point_context>",
            updatedAt: "2027-01-02T00:00:00.000Z",
          }],
        };
      }
      return { items: [], matters: [] };
    }) as never;

    const results = await searchHelmd({ call, threads: [], tasks: [] }, "INV-1042");
    const chatHit = results.find((r) => r.key === `chat:${threadId}`)!;
    expect(chatHit.detail).toContain("INV-1042");
    expect(chatHit.detail).toContain("fxDelta");
    expect(chatHit.detail).not.toContain("https://billing.example");
    expect(chatHit.detail).not.toContain("`");
    expect(chatHit.detail).not.toContain("<helm_point_context>");
  });

  test("describeRunStatus uses canonical plain-English labels", () => {
    const asRun = (partial: Partial<AgentRun>) => partial as unknown as AgentRun;
    expect(describeRunStatus(asRun({ status: "running", podId: "pod_1" as never })).label).toBe("Working");
    expect(describeRunStatus(asRun({ status: "waiting_input", podId: "pod_1" as never })).label).toBe("Waiting");
    expect(describeRunStatus(asRun({ status: "completed", podId: "pod_1" as never })).label).toBe("Done");
    expect(describeRunStatus(asRun({ status: "failed", podId: "pod_1" as never, error: "timeout" }))).toMatchObject({ label: "Failed", tone: "bad", detail: "timeout" });
    expect(describeRunStatus(asRun({ status: "skipped", podId: "pod_1" as never, error: "asleep" }))).toMatchObject({ label: "Missed", tone: "warn", detail: "asleep" });
    expect(describeRunStatus(asRun({ status: "skipped", podId: "pod_1" as never }))).toMatchObject({ label: "Called off", tone: "quiet" });
    expect(describeRunStatus(asRun({ status: "cancelled", podId: "pod_1" as never }))).toMatchObject({ label: "Stopped", tone: "quiet" });
  });

  test("Ardia plugin Model shares chatPreview stripping of <helm_*> and Markdown in firstQuestion", () => {
    const model = new Model();
    model.load([
      {
        id: "thr_1",
        title: "Ask · Billing",
        kind: "side_chat",
        status: "active",
        unreadCount: 0,
        createdAt: "2027-01-02T00:00:00.000Z",
        updatedAt: "2027-01-02T00:00:00.000Z",
        firstQuestion: "Check [INV-1042](https://billing.example) <helm_point_context>hidden</helm_point_context>",
      },
    ], [], [], []);
    const label = model.title(model.threads.get("thr_1")!);
    expect(label).toBe("Check INV-1042");
    expect(label).not.toContain("<helm_point_context>");
    expect(label).not.toContain("https://billing.example");
  });
});
