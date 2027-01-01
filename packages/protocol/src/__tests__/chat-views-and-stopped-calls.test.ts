import { describe, expect, test } from "bun:test";
import {
  chatPreview,
  liveParts,
  markdownToSlack,
  messageParts,
  newId,
  plainText,
  timeline,
  type AgentId,
  type AgentRun,
  type ChatUi,
  type ChatUiId,
  type MessageId,
  type RunId,
  type Thread,
  type ThreadId,
  type ThreadMessage,
} from "../index";

function makeRun(partial: Partial<AgentRun> & { id: RunId; threadId: ThreadId; status: AgentRun["status"] }): AgentRun {
  return {
    agentId: "agt_01HAAAAAAAAAAAAAAAAAAAAAAA" as AgentId,
    startedAt: "2027-01-02T09:00:00.000Z",
    finishedAt: "2027-01-02T09:00:05.000Z",
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    ...partial,
  } as AgentRun;
}

function makeUi(partial: Partial<ChatUi> & { id: ChatUiId; threadId: ThreadId; title: string }): ChatUi {
  return {
    fallback: `Summary for ${partial.title}`,
    kind: "blocks",
    payload: {
      blocks: [{ type: "metrics", items: [{ label: "Orders", value: "12" }] }],
    },
    createdAt: "2027-01-02T09:00:02.000Z",
    ...partial,
  };
}

describe("shown views stay shown whatever happens to the turn", () => {
  test("a view shown before a turn fails stays in the timeline above the failure notice", () => {
    const threadId = newId("thread") as ThreadId;
    const runId = newId("run") as RunId;
    const uiId = newId("chatUi") as ChatUiId;

    const run = makeRun({
      id: runId,
      threadId,
      status: "failed",
      error: "Upstream model stream reset",
    });
    const ui = makeUi({
      id: uiId,
      threadId,
      runId,
      toolCallId: "tc_show_1",
      title: "Live Orders Summary",
    });

    const rows = timeline({ threadId, messages: [], runs: [run], uis: [ui] });
    expect(rows.map((r) => r.kind)).toEqual(["ui", "failed_run"]);
    const uiRow = rows[0] as Extract<(typeof rows)[number], { kind: "ui" }>;
    expect(uiRow.ui.id).toBe(uiId);
    expect(uiRow.ui.title).toBe("Live Orders Summary");
  });

  test("a view shown before a turn is cancelled stays in the timeline with a stopped note", () => {
    const threadId = newId("thread") as ThreadId;
    const runId = newId("run") as RunId;
    const uiId = newId("chatUi") as ChatUiId;

    const run = makeRun({ id: runId, threadId, status: "cancelled" });
    const ui = makeUi({ id: uiId, threadId, runId, toolCallId: "tc_show_cancel", title: "Cancelled Chart" });

    const rows = timeline({ threadId, messages: [], runs: [run], uis: [ui] });
    expect(rows.map((r) => r.kind)).toEqual(["ui"]);
    const uiRow = rows[0] as Extract<(typeof rows)[number], { kind: "ui" }>;
    expect(uiRow.ui.id).toBe(uiId);
    expect(uiRow.cutShort).toBe("Stopped before it was finished.");
  });

  test("a view shown during a live turn is not duplicated while streaming and stays shown if the turn fails", () => {
    const threadId = newId("thread") as ThreadId;
    const runId = newId("run") as RunId;
    const uiId = newId("chatUi") as ChatUiId;
    const msgId = newId("message") as MessageId;

    const running = makeRun({ id: runId, threadId, status: "running", finishedAt: undefined });
    const ui = makeUi({ id: uiId, threadId, runId, toolCallId: "tc_live_1", title: "Streaming Chart" });

    const whileLive = timeline({
      threadId,
      messages: [],
      runs: [running],
      uis: [ui],
      live: [
        {
          messageId: msgId,
          runId,
          threadId,
          text: "Checking orders…",
          tools: [
            {
              at: 16,
              call: {
                id: "tc_live_1",
                tool: "helm_show",
                input: { title: "Streaming Chart" },
                status: "succeeded",
                output: `shown as ${uiId}`,
              },
            },
          ],
          uis: [ui],
        },
      ],
    });
    // Rendered once (inside the live row), never duplicated as a standalone row.
    expect(whileLive.filter((r) => r.kind === "ui")).toHaveLength(0);
    expect(whileLive.filter((r) => r.kind === "live")).toHaveLength(1);

    // Once the live stream disappears because the run failed without saving a message, the view stays shown.
    const failed = makeRun({ id: runId, threadId, status: "failed", error: "Connection lost" });
    const afterFail = timeline({ threadId, messages: [], runs: [failed], uis: [ui] });
    expect(afterFail.map((r) => r.kind)).toEqual(["ui", "failed_run"]);
  });

  test("an unfinished tool call on a stopped or failed turn is shown as stopped, not running", () => {
    const threadId = newId("thread") as ThreadId;
    const runId = newId("run") as RunId;
    const uiId = newId("chatUi") as ChatUiId;
    const msgId = newId("message") as MessageId;

    const ui = makeUi({ id: uiId, threadId, runId, toolCallId: "tc_mid_1", title: "Partial Laundry Chart" });
    const cancelledRun = makeRun({ id: runId, threadId, status: "cancelled" });
    const content = "Here are today's counts before checking drivers.";
    const storedMsg: ThreadMessage = {
      id: msgId,
      threadId,
      runId,
      authorType: "agent",
      authorId: "agt_01HAAAAAAAAAAAAAAAAAAAAAAA",
      authorName: "Helm",
      content,
      attachments: [],
      toolCalls: [
        { id: "tc_mid_1", tool: "helm_show", input: { title: "Partial Laundry Chart" }, status: "succeeded", output: `shown as ${uiId}` },
        { id: "tc_mid_2", tool: "helm_show", input: { title: "Drivers Table" }, status: "running" },
      ],
      order: [{ text: 23 }, { tool: "tc_mid_1" }, { text: content.length - 23 }, { tool: "tc_mid_2" }],
      createdAt: "2027-01-02T09:00:03.000Z",
    };

    const rows = timeline({ threadId, messages: [storedMsg], runs: [cancelledRun], uis: [ui] });
    expect(rows.map((r) => r.kind)).toEqual(["message"]);
    const msgRow = rows[0] as Extract<(typeof rows)[number], { kind: "message" }>;

    // Already-shown UI stays rendered as a ui part.
    expect(msgRow.parts.some((p) => p.kind === "ui" && p.ui.id === uiId)).toBe(true);

    // Unfinished call is projected as stopped, not running.
    const toolPart = msgRow.parts.find((p) => p.kind === "tool");
    expect(toolPart?.kind).toBe("tool");
    if (toolPart?.kind === "tool") {
      expect(toolPart.call.status).toBe("stopped");
    }

    const toolBlock = msgRow.blocks.find((b) => b.kind === "tools");
    expect(toolBlock?.kind).toBe("tools");
    if (toolBlock?.kind === "tools") {
      expect(toolBlock.group.summary).toContain("stopped");
      expect(toolBlock.group.summary).not.toContain("working");
    }

    // Cut-short note names the stopped call.
    expect(msgRow.cutShort).toContain("Stopped before it was finished.");
    expect(msgRow.cutShort).toContain("Drivers Table");

    // Live parts on the active message still see its live shape cleanly.
    const live = liveParts({
      text: content,
      tools: storedMsg.toolCalls.map((call, idx) => ({ call, at: idx === 0 ? 23 : content.length })),
      order: storedMsg.order,
      uis: [ui],
    });
    expect(live.some((p) => p.kind === "ui" && p.ui.id === uiId)).toBe(true);
  });
});

describe("plainText preserves snake_case and double-underscore identifiers", () => {
  test("never splits or strips intraword single or double underscores", () => {
    const cases: [string, string][] = [
      ["LAST_NEEDLE_OMEGA: Closing laundry shift #5000", "LAST_NEEDLE_OMEGA: Closing laundry shift #5000"],
      ["foo_bar_baz and a_b_c", "foo_bar_baz and a_b_c"],
      ["foo__bar__baz stays intact", "foo__bar__baz stays intact"],
      ["use _emphasis_ and __strong__ normally", "use emphasis and strong normally"],
      ["__dunder__ at word edges strips to dunder", "dunder at word edges strips to dunder"],
      ["mixed_id with _italic_ and another__id__here", "mixed_id with italic and another__id__here"],
    ];

    for (const [input, expected] of cases) {
      expect(plainText([{ kind: "text", markdown: input }], { mode: "plain" })).toBe(expected);
    }

    expect(markdownToSlack("Keep foo__bar__baz and __bold__")).toBe("Keep foo__bar__baz and *bold*");
  });

  test("chatPreview keeps snake_case identifiers intact in one-line preview", () => {
    const threadId = newId("thread") as ThreadId;
    const thread = {
      id: threadId,
      title: "Operations",
      kind: "side_chat",
      status: "active",
      unreadCount: 0,
      createdAt: "2027-01-02T09:00:00.000Z",
      updatedAt: "2027-01-02T09:05:00.000Z",
    } as Thread;
    const msg: ThreadMessage = {
      id: newId("message") as MessageId,
      threadId,
      authorType: "agent",
      authorId: "agt_01HAAAAAAAAAAAAAAAAAAAAAAA",
      authorName: "Helm",
      content: "LAST_NEEDLE_OMEGA: Closing laundry shift #5000 with foo__bar__baz",
      attachments: [],
      toolCalls: [],
      createdAt: "2027-01-02T09:05:00.000Z",
    };

    const preview = chatPreview({ thread, messages: [msg] });
    expect(preview.line).toBe("LAST_NEEDLE_OMEGA: Closing laundry shift #5000 with foo__bar__baz");
    expect(messageParts(msg)).toHaveLength(1);
  });
});
