import { describe, expect, test } from "bun:test";
import {
  chatPreview,
  cleanChatTitle,
  collapseToolSteps,
  copyMessageMarkdown,
  draftChatTitle,
  exportChatMarkdown,
  extractUiIdFromToolCall,
  failedRunNoticeText,
  HANDOFF_RESULT_AUTHOR_ID,
  isPlaceholderChatTitle,
  liveParts,
  markdownToSlack,
  messageParts,
  missedRunNoticeText,
  newId,
  orderFromLive,
  plainText,
  redactChatDebugText,
  redactDiagText,
  RUN_INTERRUPTED_SUMMARY,
  runNoticeText,
  runStatusLabel,
  searchSnippet,
  stripChatContext,
  stripMarkdown,
  threadNotices,
  timeline,
  toolGroupSummary,
  trimOrderedText,
  validateHelmShowInput,
  waitingChatIds,
  waitingNoticeText,
  withoutTaskKey,
  type AgentId,
  type AgentRun,
  type ChatUi,
  type ChatUiId,
  type LiveMessage,
  type MessageId,
  type PodId,
  type RunId,
  type SecretRequest,
  type Task,
  type TaskId,
  type Thread,
  type ThreadId,
  type ThreadMessage,
  type ToolCall,
} from "../index";

const thr = "thr_01J00000000000000000000001" as ThreadId;
const agt = "agt_00000000000000000000000001" as AgentId;
const run1 = "run_01J00000000000000000000001" as RunId;
const podA = "pod_01J0000000000000000000000A" as PodId;
const podB = "pod_01J0000000000000000000000B" as PodId;
const ui1Id = "ui_01J00000000000000000000001" as ChatUiId;
const ui2Id = "ui_01J00000000000000000000002" as ChatUiId;

function msg(over: Partial<ThreadMessage> & { content?: string } = {}): ThreadMessage {
  return {
    id: (over.id ?? newId("message")) as MessageId,
    threadId: over.threadId ?? thr,
    authorType: over.authorType ?? "owner",
    authorId: over.authorId ?? "owner",
    authorName: over.authorName ?? "Owner",
    content: over.content ?? "",
    attachments: over.attachments ?? [],
    toolCalls: over.toolCalls ?? [],
    createdAt: over.createdAt ?? "2027-01-01T10:00:00.000Z",
    ...(over.order !== undefined && { order: over.order }),
    ...(over.runId !== undefined && { runId: over.runId }),
    ...(over.podId !== undefined && { podId: over.podId }),
  };
}

function tool(id: string, over: Partial<ToolCall> = {}): ToolCall {
  return {
    id,
    tool: over.tool ?? "read_file",
    input: over.input ?? { path: "src/app.ts" },
    status: over.status ?? "succeeded",
    ...over,
  };
}

function chatUi(over: Partial<ChatUi> = {}): ChatUi {
  return {
    id: over.id ?? ui1Id,
    threadId: over.threadId ?? thr,
    runId: over.runId ?? run1,
    ...(over.toolCallId !== undefined && { toolCallId: over.toolCallId }),
    title: over.title ?? "Quarterly revenue",
    fallback: over.fallback ?? "Q1: $10k · Q2: $14k",
    kind: over.kind ?? "blocks",
    payload: over.payload ?? { blocks: [{ type: "markdown", content: "Q1: $10k" }] },
    createdAt: over.createdAt ?? "2027-01-01T10:00:01.000Z",
  };
}

function thread(over: Partial<Thread> = {}): Thread {
  return {
    id: over.id ?? thr,
    roleId: agt,
    title: over.title ?? "Chat",
    kind: over.kind ?? "side_chat",
    status: over.status ?? "active",
    autoArchiveOnTaskLand: false,
    unreadCount: over.unreadCount ?? 0,
    createdAt: over.createdAt ?? "2027-01-01T09:00:00.000Z",
    updatedAt: over.updatedAt ?? "2027-01-01T10:00:00.000Z",
    ...over,
  };
}

function run(over: Partial<AgentRun> = {}): AgentRun {
  return {
    id: over.id ?? run1,
    agentId: agt,
    threadId: over.threadId ?? thr,
    podId: over.podId ?? podA,
    epoch: over.epoch ?? 1,
    status: over.status ?? "completed",
    model: over.model ?? "claude-opus",
    inputTokens: over.inputTokens ?? 0,
    outputTokens: over.outputTokens ?? 0,
    cachedTokens: over.cachedTokens ?? 0,
    estimatedCostUsd: over.estimatedCostUsd ?? 0,
    ...over,
  };
}

/* ========================================================================== */
/* 1. Nasty-inputs table collected from all existing parsers                  */
/* ========================================================================== */

describe("messageParts: united parser table (nasty inputs from all legacy parsers)", () => {
  test.each([
    {
      name: "leading [Browser Tab #7 (Slack)] with app name and multiline body",
      input: "[Browser Tab #7 (Slack): Slack | #ops — weekly — https://app.slack.com/client/T1/C2]\n\nSummarize this channel\n\nand list owners",
      expectParts: [
        { kind: "context", source: "tab", label: "Slack", url: "https://app.slack.com/client/T1/C2", tabId: 7, appName: "Slack" },
        { kind: "text", markdown: "Summarize this channel\n\nand list owners" },
      ],
      expectPlain: "Summarize this channel and list owners",
    },
    {
      name: "leading [Browser Tab #3] without app name",
      input: "[Browser Tab #3: Admin — Users — https://admin.example.com/u]\n\nCheck it",
      expectParts: [
        { kind: "context", source: "tab", label: "Admin — Users", url: "https://admin.example.com/u", tabId: 3 },
        { kind: "text", markdown: "Check it" },
      ],
      expectPlain: "Check it",
    },
    {
      name: "quoted [Browser Tab #3] NOT at start stays plain text",
      input: "See [Browser Tab #3: x — https://a.com/]\n\nbody",
      expectParts: [{ kind: "text", markdown: "See [Browser Tab #3: x — https://a.com/]\n\nbody" }],
      expectPlain: "See [Browser Tab #3: x — https://a.com/] body",
    },
    {
      name: "[Browser Tab #3] without blank line stays plain text",
      input: "[Browser Tab #3: x — https://a.com/] no blank line",
      expectParts: [{ kind: "text", markdown: "[Browser Tab #3: x — https://a.com/] no blank line" }],
      expectPlain: "[Browser Tab #3: x — https://a.com/] no blank line",
    },
    {
      name: "<helm_point_context> element with URL and screenshot",
      input: [
        "Refund this order",
        "",
        "<helm_point_context>",
        'Pointed at: Admin · "Order #4821 · Refund requested"',
        "Source: Helm Web App · Admin (tabId=7) · https://admin.acme.test/orders?id=4821",
        "Element: row",
        "Context:",
        "Order #4821 Refund requested $120",
        "</helm_point_context>",
      ].join("\n"),
      expectParts: [
        { kind: "text", markdown: "Refund this order" },
        {
          kind: "context",
          source: "point",
          label: 'Admin · "Order #4821 · Refund requested"',
          url: "https://admin.acme.test/orders?id=4821",
        },
      ],
      expectPlain: "Refund this order",
    },
    {
      name: "<helm_point_context> whole-screen Viewing variant",
      input: [
        "Which one is oldest?",
        "",
        "<helm_point_context>",
        'Viewing: Google Chrome · "Pull requests"',
        'Source: Google Chrome (com.google.Chrome) · window "Pull requests - Google Chrome"',
        "URL: https://github.com/acme/app/pulls",
        "Context:",
        "Pull requests",
        "</helm_point_context>",
      ].join("\n"),
      expectParts: [
        { kind: "text", markdown: "Which one is oldest?" },
        {
          kind: "context",
          source: "point",
          label: 'Google Chrome · "Pull requests"',
          url: "https://github.com/acme/app/pulls",
          viewing: true,
        },
      ],
      expectPlain: "Which one is oldest?",
    },
    {
      name: "<helm_view_context> legacy Talk to Agent block",
      input: 'What is this?\n\n<helm_view_context>\nViewing in Helm: Admin (tabId=7) · https://admin.test\nBody line\n</helm_view_context>',
      expectParts: [
        { kind: "text", markdown: "What is this?" },
        { kind: "context", source: "view", label: "Admin", viewing: true },
      ],
      expectPlain: "What is this?",
    },
    {
      name: "<helm_app_context> JSON studio anchor",
      input: 'Make this chart blue\n\n<helm_app_context>\n{"label":"Revenue chart","appId":"app_1234","pageId":"pg_home","componentId":"cmp_chart1","detail":"Bar chart on Home"}\n</helm_app_context>',
      expectParts: [
        { kind: "text", markdown: "Make this chart blue" },
        { kind: "context", source: "app", label: "Revenue chart", appId: "app_1234", pageId: "pg_home", componentId: "cmp_chart1", detail: "Bar chart on Home" },
      ],
      expectPlain: "Make this chart blue",
    },
    {
      name: "<helm_citations> with comment, anchor, and body",
      input: [
        "Please fix both",
        "",
        "<helm_citations>",
        "The following citations refer to earlier messages.",
        JSON.stringify([
          { id: "quote-1", messageId: "msg_a", author: "Helm", text: "Check staging first", comment: "Check DB migrations too", start: 0, end: 19, prefix: "", suffix: ". Then" },
        ]),
        "</helm_citations>",
      ].join("\n"),
      expectParts: [
        { kind: "text", markdown: "Please fix both" },
        {
          kind: "citation",
          id: "quote-1",
          messageId: "msg_a",
          author: "Helm",
          quote: "Check staging first",
          comment: "Check DB migrations too",
          anchor: { start: 0, end: 19, prefix: "", suffix: ". Then" },
        },
      ],
      expectPlain: "Please fix both",
    },
    {
      name: "<helm_citations> with ONLY citations (no body) uses comment/quote in plainText",
      input: '<helm_citations>\n[{"text":"Quoted line","comment":"Explain this"}]\n</helm_citations>',
      expectParts: [{ kind: "citation", quote: "Quoted line", comment: "Explain this" }],
      expectPlain: "Explain this",
    },
    {
      name: "stacked tab + citations + point context all in one message",
      input: [
        "[Browser Tab #4 (GitHub): PR #42 — https://github.com/acme/repo/pull/42]",
        "",
        "Review this",
        "",
        '<helm_citations>\n[{"text":"retry loop"}]\n</helm_citations>',
        "",
        "<helm_point_context>\nPointed at: GitHub · \"Files changed\"\n</helm_point_context>",
      ].join("\n"),
      expectParts: [
        { kind: "context", source: "tab", label: "GitHub", tabId: 4 },
        { kind: "text", markdown: "Review this" },
        { kind: "citation", quote: "retry loop" },
        { kind: "context", source: "point", label: 'GitHub · "Files changed"' },
      ],
      expectPlain: "Review this",
    },
    {
      name: "broken unclosed <helm_point_context> strips XML tag, never throws, never shows raw XML",
      input: "Who replied?\n<helm_point_context>\nprivate info",
      expectParts: [{ kind: "text", markdown: "Who replied?\n\nprivate info" }],
      expectPlain: "Who replied? private info",
    },
    {
      name: "malformed <helm_citations> (bad JSON) degrades to text without XML tags",
      input: "Hi\n\n<helm_citations>\nnot valid [json\n</helm_citations>",
      expectParts: [{ kind: "text", markdown: "Hi\n\nnot valid [json" }],
      expectPlain: "Hi not valid [json",
    },
    {
      name: "stray closing </helm_point_context> tag is stripped",
      input: "Hello </helm_point_context> world",
      expectParts: [{ kind: "text", markdown: "Hello\n\nworld" }],
      expectPlain: "Hello world",
    },
    {
      name: "empty <helm_point_context></helm_point_context> produces no raw XML",
      input: "Just text\n<helm_point_context></helm_point_context>",
      expectParts: [{ kind: "text", markdown: "Just text" }],
      expectPlain: "Just text",
    },
    {
      name: "unknown <helm_future_block> strips tags and preserves inner text",
      input: "Before\n<helm_future_block>inside</helm_future_block>\nAfter",
      expectParts: [{ kind: "text", markdown: "Before\n\ninside\n\nAfter" }],
      expectPlain: "Before inside After",
    },
    {
      name: "<helm_point_context> inside inline code span or fenced block stays intact",
      input: "Use `<helm_point_context>` or:\n```html\n<helm_point_context>\nfoo\n</helm_point_context>\n```",
      expectParts: [{ kind: "text", markdown: "Use `<helm_point_context>` or:\n```html\n<helm_point_context>\nfoo\n</helm_point_context>\n```" }],
      expectPlain: "Use <helm_point_context> or: <helm_point_context> foo </helm_point_context>",
    },
  ])("$name", ({ input, expectParts, expectPlain }) => {
    const parts = messageParts(msg({ content: input }));
    expect(parts).toMatchObject(expectParts);
    // Non-code outputs must never contain raw <helm_...> tags
    if (!input.includes("`")) {
      for (const p of parts) {
        if (p.kind === "text") expect(p.markdown).not.toMatch(/<\/?helm_/i);
      }
      expect(plainText(parts)).not.toMatch(/<\/?helm_/i);
    }
    expect(plainText(parts)).toBe(expectPlain);
  });

  test("system events: T3 Code watcher, handoff report, and continuity note", () => {
    const t3 = msg({
      authorType: "system",
      authorId: "t3-mcp-watcher",
      authorName: "T3 Code",
      content: "T3 Code thread https://t3.test/t/42 (t3code_a) settled: **completed**.\n\nMerged PR #42.",
    });
    expect(messageParts(t3)).toEqual([
      { kind: "event", source: "t3", tone: "ok", summary: "T3 Code completed", detail: t3.content, url: "https://t3.test/t/42" },
    ]);

    for (const [status, summary, tone] of [
      ["idle", "T3 Code completed", "ok"],
      ["waiting_input", "T3 Code waiting for input", "warn"],
      ["still running", "T3 Code timed out", "warn"],
      ["failed", "T3 Code failed", "bad"],
      ["unknown", "T3 Code failed", "bad"],
      ["cancelled", "T3 Code cancelled", "quiet"],
    ] as const) {
      const m = msg({ authorType: "system", authorId: "t3-mcp-watcher", content: `T3 Code thread x (s) settled: **${status}**.` });
      expect(messageParts(m)[0]).toMatchObject({ kind: "event", source: "t3", summary, tone });
    }

    const handoff = msg({
      authorType: "system",
      authorId: HANDOFF_RESULT_AUTHOR_ID,
      authorName: "Background chat",
      content: 'Background chat "Read the \\"alert\\" code" (thr_01J00000000000000000000099) finished.\n\nRAW_REPORT',
    });
    expect(messageParts(handoff)).toEqual([
      {
        kind: "event",
        source: "handoff",
        tone: "ok",
        summary: 'Read the \\"alert\\" code finished',
        detail: handoff.content,
        threadId: "thr_01J00000000000000000000099" as ThreadId,
      },
    ]);

    const cont = msg({
      authorType: "system",
      authorId: "helm-continuity",
      authorName: "Helm",
      content: "Claude Code is not signed in on MacBook; moved this turn to Studio.",
    });
    expect(messageParts(cont)).toEqual([
      { kind: "event", source: "continuity", tone: "quiet", summary: cont.content },
    ]);
  });
});

/* ========================================================================== */
/* 2. Order, liveParts === messageParts, and UI matching                      */
/* ========================================================================== */

describe("order, liveParts === messageParts, and UI parts", () => {
  test("interleaved text, tools, and UI produce identical parts live and stored", () => {
    const c1 = tool("c1", { tool: "read_file", input: { path: "a.ts" } });
    const c2 = tool("c2", { tool: "helm_show", input: { title: "Quarterly revenue" }, output: `shown as ${ui1Id}` });
    const ui = chatUi({ id: ui1Id, toolCallId: "c2" });

    const rawText = "  Checking numbers.\n\nHere is the chart.\n\nAll set.  ";
    const rawOrder = orderFromLive(rawText.length, [
      { at: 19, call: c1 },
      { at: 39, call: c2 },
    ]);
    const live: LiveMessage = {
      threadId: thr,
      runId: run1,
      messageId: "msg_01J00000000000000000000001" as MessageId,
      text: rawText,
      tools: [
        { at: 19, call: c1 },
        { at: 39, call: c2 },
      ],
      order: rawOrder,
    };

    const { content, order } = trimOrderedText(rawText, rawOrder);
    const stored = msg({
      id: live.messageId,
      authorType: "agent",
      authorId: agt,
      authorName: "Helm",
      content,
      toolCalls: [c1, c2],
      order,
      runId: run1,
    });

    const fromLive = liveParts(live, { uis: [ui] });
    const fromStored = messageParts(stored, { uis: [ui] });
    expect(fromLive).toEqual(fromStored);
    expect(fromStored).toEqual([
      { kind: "text", markdown: "Checking numbers." },
      { kind: "tool", call: c1 },
      { kind: "text", markdown: "Here is the chart." },
      { kind: "ui", ui, call: c2 },
      { kind: "text", markdown: "All set." },
    ]);
  });

  test("matches helm_show UI by output string when toolCallId is null (MCP harnesses)", () => {
    const c = tool("toolu_mcp", { tool: "mcp__helm__helm_show", output: `shown as ${ui2Id}\nWarnings:\n- minor note` });
    const ui = chatUi({ id: ui2Id, toolCallId: undefined });
    expect(extractUiIdFromToolCall(c)).toBe(ui2Id);
    const parts = messageParts(msg({ authorType: "agent", content: "Look above.", toolCalls: [c], order: [{ tool: "toolu_mcp" }, { text: 11 }] }), { uis: [ui] });
    expect(parts).toEqual([
      { kind: "ui", ui, call: c },
      { kind: "text", markdown: "Look above." },
    ]);
  });

  test("old messages without order put unmentioned calls first, leftover chars at end", () => {
    const c1 = tool("c1");
    const c2 = tool("c2");
    const legacy = msg({ authorType: "agent", content: "Done.", toolCalls: [c1, c2] });
    expect(messageParts(legacy)).toEqual([
      { kind: "tool", call: c1 },
      { kind: "tool", call: c2 },
      { kind: "text", markdown: "Done." },
    ]);

    // Partial order: c1 unmentioned (comes first), c2 after first 5 chars, rest at end.
    const partial = msg({ authorType: "agent", content: "Hello world!", toolCalls: [c1, c2], order: [{ text: 5 }, { tool: "c2" }] });
    expect(messageParts(partial)).toEqual([
      { kind: "tool", call: c1 },
      { kind: "text", markdown: "Hello" },
      { kind: "tool", call: c2 },
      { kind: "text", markdown: "world!" },
    ]);
  });
});

/* ========================================================================== */
/* 3. timeline(): grouping, folding repeats, cut-short, waiting, moved, usage */
/* ========================================================================== */

describe("timeline()", () => {
  test("folds consecutive identical succeeded calls (×3) identically live and stored, never folds running/failed/truncated", () => {
    const r1 = tool("c1", { tool: "read_file", input: { path: "a.ts" } });
    const r2 = tool("c2", { tool: "read_file", input: { path: "a.ts" } });
    const r3 = tool("c3", { tool: "read_file", input: { path: "a.ts" } });
    const fail = tool("c4", { tool: "read_file", input: { path: "a.ts" }, status: "failed", error: "nope" });
    const trunc1 = tool("c5", { tool: "read_file", input: null, omitted: ["input"], inputLine: "path: /very/long/…" });
    const trunc2 = tool("c6", { tool: "read_file", input: null, omitted: ["input"], inputLine: "path: /very/long/…" });
    const all = [r1, r2, r3, fail, trunc1, trunc2];

    const steps = collapseToolSteps(all);
    expect(steps.map((s) => [s.call.id, s.count])).toEqual([
      ["c3", 3],
      ["c4", 1],
      ["c5", 1],
      ["c6", 1],
    ]);
    expect(toolGroupSummary([r1, r2, r3])).toBe("3 steps");
    expect(toolGroupSummary([r1, fail])).toBe("2 steps · 1 failed");

    // Live vs stored timeline blocks have identical folded steps
    const liveStream: LiveMessage = {
      threadId: thr,
      runId: run1,
      messageId: "msg_01J00000000000000000000010" as MessageId,
      text: "Intro\n\nOutro",
      tools: [r1, r2, r3].map((call) => ({ at: 5, call })),
    };
    const storedMsg = msg({
      id: liveStream.messageId,
      authorType: "agent",
      authorId: agt,
      authorName: "Helm",
      content: "Intro\n\nOutro",
      toolCalls: [r1, r2, r3],
      order: [{ text: 5 }, { tool: "c1" }, { tool: "c2" }, { tool: "c3" }, { text: 7 }],
      runId: run1,
    });

    const liveRow = timeline({ threadId: thr, messages: [], live: [liveStream] })[0]!;
    const storedRow = timeline({ threadId: thr, messages: [storedMsg] })[0]!;
    expect(liveRow.kind).toBe("live");
    expect(storedRow.kind).toBe("message");
    if (liveRow.kind === "live" && storedRow.kind === "message") {
      expect(liveRow.blocks.map((b) => (b.kind === "tools" ? b.group.steps.map((s) => s.count) : b.part.kind))).toEqual([
        "text",
        [3],
        "text",
      ]);
      expect(storedRow.blocks.map((b) => (b.kind === "tools" ? b.group.steps.map((s) => s.count) : b.part.kind))).toEqual([
        "text",
        [3],
        "text",
      ]);
    }
  });

  test("emits moved, cut-short, usage, waiting messages below live, and failed/missed banners", () => {
    const m1 = msg({ id: "msg_01J00000000000000000000001" as MessageId, authorType: "owner", content: "Start", createdAt: "2027-01-01T10:00:00.000Z" });
    const m2 = msg({ id: "msg_01J00000000000000000000002" as MessageId, authorType: "agent", authorId: agt, content: "Part 1", runId: run1, podId: podA, createdAt: "2027-01-01T10:00:01.000Z" });
    const m3 = msg({ id: "msg_01J00000000000000000000003" as MessageId, authorType: "agent", authorId: agt, content: "Part 2", runId: run1, podId: podB, createdAt: "2027-01-01T10:00:02.000Z" });
    const m4 = msg({ id: "msg_01J00000000000000000000004" as MessageId, authorType: "owner", content: "Wait for me", createdAt: "2027-01-01T10:00:03.000Z" });

    const r1 = run({ id: run1, status: "cancelled", summary: RUN_INTERRUPTED_SUMMARY, inputTokens: 100, outputTokens: 50, finishedAt: "2027-01-01T10:00:02.500Z" });
    const r2 = run({ id: "run_01J00000000000000000000002" as RunId, status: "running", startedAt: "2027-01-01T10:00:02.600Z" });
    const r3 = run({ id: "run_01J00000000000000000000003" as RunId, status: "queued", waiting: [m4.id] });
    const live: LiveMessage = { threadId: thr, runId: r2.id, messageId: "msg_01J00000000000000000000005" as MessageId, text: "Working...", tools: [] };

    const rows = timeline({ threadId: thr, messages: [m1, m2, m3, m4], runs: [r1, r2, r3], live: [live] });
    expect(rows.map((r) => r.kind)).toEqual(["message", "message", "moved", "message", "live", "message", "waiting_note"]);
    expect(rows[2]).toMatchObject({ kind: "moved", from: podA, to: podB, back: false });
    expect(rows[3]).toMatchObject({ kind: "message", cutShort: "Interrupted by your next message.", usage: { run: r1, toolCount: 0 } });
    // Waiting owner message sits below live reply
    expect(rows[5]).toMatchObject({ kind: "message", message: m4, waiting: true });
    expect(rows[6]).toMatchObject({ kind: "waiting_note", who: "owner" });

    // Failed & missed banners when no newer message followed
    const failed = run({ id: "run_01J00000000000000000000004" as RunId, status: "failed", error: "boom", finishedAt: "2027-01-01T10:01:00.000Z" });
    const missed = run({ id: "run_01J00000000000000000000005" as RunId, status: "skipped", error: "Missed", dueAt: "2027-01-01T10:02:00.000Z" });
    const withBanners = timeline({ threadId: thr, messages: [m1], runs: [failed, missed] });
    expect(withBanners.map((r) => r.kind)).toEqual(["message", "failed_run", "missed_run"]);
  });
});

/* ========================================================================== */
/* 4. plainText, stripMarkdown, searchSnippet, chatPreview                    */
/* ========================================================================== */

describe("plainText, searchSnippet, and chatPreview", () => {
  test("plainText modes: plain (no Markdown/XML), copy (citations + markdown), model (UI fallback)", () => {
    const ui = chatUi({ title: "Revenue", fallback: "| Q | Rev |\n|---|---|\n| Q1 | **$10k** |" });
    const c = tool("c1", { tool: "helm_show", output: `shown as ${ui.id}` });
    const text = "## Summary\nSee [INV-1042](https://billing.test/1042) and `code`.";
    const m = msg({
      authorType: "agent",
      content: text,
      toolCalls: [c],
      order: [{ text: text.length }, { tool: "c1" }],
    });
    const parts = messageParts(m, { uis: [ui] });
    expect(plainText(parts)).toBe("Summary See INV-1042 and code. Q · Rev Q1 · $10k");
    expect(plainText(parts, { mode: "model" })).toContain('[UI "Revenue" (ui_01J00000000000000000000001)]');
    expect(plainText(parts, { mode: "model" })).toContain("**$10k**");
    expect(stripMarkdown("Check ~~old~~ **new** [link](https://x.test)")).toBe("Check old new link");
  });

  test("searchSnippet redacts secrets and strips XML + Markdown", () => {
    const raw = "Token sk-ant-api03-123456789012345678901234567890 for **deploy**\n<helm_point_context>\nsecret screen\n</helm_point_context>";
    const snippet = searchSnippet(raw, ["deploy"]);
    expect(snippet).toContain("deploy");
    expect(snippet).not.toContain("sk-ant-api03");
    expect(snippet).not.toContain("**");
    expect(snippet).not.toContain("<helm_point_context>");
  });

  test("chatPreview unites chatLabel, withoutTaskKey, waiting status, running, unread, and line", () => {
    const task: Task = {
      id: "task_01J00000000000000000000001" as TaskId,
      key: "T-42",
      title: "Fix login",
      description: "",
      status: "working",
      domain: "engineering",
      priority: "normal",
      assigneeRoleIds: [],
      threadId: thr,
      labels: [],
      createdBy: "owner",
      createdAt: "2027-01-01T09:00:00.000Z",
      updatedAt: "2027-01-01T10:00:00.000Z",
    };

    const tTask = thread({ kind: "task_thread", taskId: task.id, title: "T-42: Fix login", unreadCount: 2 });
    const secret: SecretRequest = {
      id: "sr_1",
      threadId: thr,
      runId: run1,
      roleId: agt,
      title: "API Key",
      reason: "Need key",
      fields: [{ name: "key", label: "Key", secret: true, required: true }],
      delivery: "secretRef",
      status: "pending",
      createdAt: "2027-01-01T10:00:00.000Z",
    };

    const pWait = chatPreview({ thread: tTask, task, secretRequests: [secret], runs: [run({ status: "running" })] });
    expect(pWait).toMatchObject({
      title: "T-42: Fix login",
      shortTitle: "Fix login",
      taskKey: "T-42",
      status: "waiting",
      statusLabel: "Needs input",
      listed: true,
    });

    const tAsk = thread({ title: "Ask · Slack", unreadCount: 0 });
    const pAsk = chatPreview({
      thread: tAsk,
      firstOwnerMessage: "Who replied?\n\n<helm_point_context>\nPointed at: Slack\n</helm_point_context>",
    });
    expect(pAsk).toMatchObject({ title: "Who replied?", shortTitle: "Who replied?", source: "Slack", status: "idle" });

    expect(withoutTaskKey("T-42: Fix login", { taskId: task.id }, task)).toEqual({ title: "Fix login", key: "T-42" });
    expect(withoutTaskKey("T-42: Typed by user", { taskId: undefined })).toEqual({ title: "T-42: Typed by user" });
    expect(draftChatTitle("  \nWhy did March fail?\nMore\n<helm_point_context>\nx\n</helm_point_context>")).toBe("Why did March fail?");
    expect(isPlaceholderChatTitle("Ask · Slack", "hello")).toBe(true);
    expect(isPlaceholderChatTitle("My custom chat", "hello")).toBe(false);
    expect(cleanChatTitle('"Prod deploy stuck."')).toBe("Prod deploy stuck");
    expect(cleanChatTitle("Untitled")).toBeUndefined();
    expect(stripChatContext("Hi\n<helm_point_context>\nx\n</helm_point_context>")).toBe("Hi");
    expect(runStatusLabel(run({ status: "skipped", error: "late" }))).toBe("Missed");
    expect(runStatusLabel(run({ status: "skipped", summary: "Called off" }))).toBe("Called off");

    // waitingChatIds rolls child handoff waits up to parent
    const child = thread({
      id: "thr_01J00000000000000000000002" as ThreadId,
      parentThreadId: thr,
      handoff: { originRunId: run1, skill: "general", effort: "high" },
    });
    const waiting = waitingChatIds({
      threads: [thread(), child],
      runs: [],
      secretRequests: [{ ...secret, threadId: child.id }],
    });
    expect(waiting.has(thr)).toBe(true);
    expect(waiting.has(child.id)).toBe(true);
  });
});

/* ========================================================================== */
/* 5. validateHelmShowInput: one-line errors, limits, and breakage warnings   */
/* ========================================================================== */

describe("validateHelmShowInput", () => {
  test("returns one-line actionable errors for invalid inputs", () => {
    const cases: [unknown, RegExp][] = [
      [null, /JSON object/],
      [{ title: "", fallback: "x", kind: "html", html: "<p>a</p>" }, /non-empty title/],
      [{ title: "T", fallback: "", kind: "html", html: "<p>a</p>" }, /non-empty fallback/],
      [{ title: "T", fallback: "F", kind: "svg" }, /blocks.*html.*app/],
      [{ title: "T", fallback: "F", kind: "blocks", blocks: [] }, /non-empty blocks/],
      [{ title: "T", fallback: "F", kind: "blocks", blocks: [{ type: "nope" }] }, /unknown type "nope"/],
      [{ title: "T", fallback: "F", kind: "blocks", blocks: Array.from({ length: 61 }, () => ({ type: "markdown", content: "x" })) }, /at most 60/],
      [{ title: "T", fallback: "F", kind: "html", html: "   " }, /non-empty html/],
      [{ title: "T", fallback: "F", kind: "html", html: "x".repeat(2 * 1024 * 1024 + 100) }, /too large/],
      [{ title: "T", fallback: "F", kind: "app" }, /app: \{ appId/],
      [{ title: "T", fallback: "F", kind: "html", html: "<p>ok</p>", height: -5 }, /height/],
      [
        {
          title: "T",
          fallback: "F",
          kind: "html",
          html: "<p>ok</p>",
          actions: [
            { name: "a", server: "s", tool: "t1" },
            { name: "a", server: "s", tool: "t2" },
          ],
        },
        /Duplicate action name "a"/,
      ],
    ];
    for (const [input, re] of cases) {
      const res = validateHelmShowInput(input);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toMatch(re);
        expect(res.error).not.toContain("\n");
      }
    }
  });

  test("warns on external network URLs, opaque origin storage, mismatched table/chart keys, undeclared actions, and clamps height", () => {
    const htmlRes = validateHelmShowInput({
      title: "Dashboard",
      fallback: "<div>raw</div>",
      kind: "html",
      html: '<script src="https://cdn.test/lib.js"></script><script>localStorage.setItem("a","b")</script>',
      height: 900,
    });
    expect(htmlRes.ok).toBe(true);
    if (htmlRes.ok) {
      expect(htmlRes.value.payload.height).toBe(520);
      expect(htmlRes.value.warnings.some((w) => w.includes("no network"))).toBe(true);
      expect(htmlRes.value.warnings.some((w) => w.includes("opaque origin"))).toBe(true);
      expect(htmlRes.value.warnings.some((w) => w.includes("clamped to 520px"))).toBe(true);
      expect(htmlRes.value.warnings.some((w) => w.includes("raw HTML"))).toBe(true);
    }

    const blocksRes = validateHelmShowInput({
      title: "Report",
      fallback: "Revenue report",
      kind: "blocks",
      blocks: [
        { type: "table", columns: [{ key: "name", label: "Name" }], rows: [{ wrong: 1 }], rowActions: [{ id: "a1", label: "Go", action: "missing_act" }] },
        { type: "chart", chartType: "bar", data: [{ x: 1 }], xKey: "x", yKey: "missingY" },
      ],
    });
    expect(blocksRes.ok).toBe(true);
    if (blocksRes.ok) {
      expect(blocksRes.value.warnings.some((w) => w.includes("do not match"))).toBe(true);
      expect(blocksRes.value.warnings.some((w) => w.includes("missing_act"))).toBe(true);
      expect(blocksRes.value.warnings.some((w) => w.includes("missingY"))).toBe(true);
    }
  });
});

/* ========================================================================== */
/* 6. Speed: 5,000 messages + 400 tool calls, streaming words                 */
/* ========================================================================== */

describe("timeline() speed", () => {
  test("5,000 messages and a live turn of 400 tool calls does not rebuild history on each streamed word", () => {
    const messages: ThreadMessage[] = Array.from({ length: 5_000 }, (_, i) =>
      msg({
        id: `msg_01J00000000000000000${String(i).padStart(6, "0")}` as MessageId,
        authorType: i % 2 === 0 ? "owner" : "agent",
        authorId: i % 2 === 0 ? "owner" : agt,
        authorName: i % 2 === 0 ? "Owner" : "Helm",
        content: `Message number ${i} with **markdown** and details.`,
        createdAt: new Date(Date.UTC(2027, 0, 1, 0, 0, i)).toISOString(),
      }),
    );
    const runs = [run({ id: run1, status: "running" })];
    const tools = Array.from({ length: 400 }, (_, i) => ({
      at: i % 20 === 0 ? Math.floor(i / 20) * 5 : Math.floor(i / 20) * 5,
      call: tool(`tc_${i}`, { tool: i % 3 === 0 ? "read_file" : "bash", input: { path: `src/f${Math.floor(i / 4)}.ts` } }),
    }));

    // Cold build (5,000 messages)
    const t0 = performance.now();
    const initial = timeline({ threadId: thr, messages, runs });
    const coldMs = performance.now() - t0;
    expect(initial).toHaveLength(5_000);
    expect(coldMs).toBeLessThan(1_000);

    // 200 streamed words on top of the same 5,000 messages + 400 live tool calls
    let text = "word ".repeat(20);
    const t1 = performance.now();
    let lastRows = initial;
    for (let w = 0; w < 200; w++) {
      text += `w${w} `;
      const live: LiveMessage = {
        threadId: thr,
        runId: run1,
        messageId: "msg_01J00000000000000000999999" as MessageId,
        text,
        tools,
      };
      lastRows = timeline({ threadId: thr, messages, runs, live: [live] });
    }
    const streamMs = performance.now() - t1;
    expect(lastRows).toHaveLength(5_001);
    // History row object references are preserved across streamed words (not rebuilt anew!)
    expect(lastRows[0]).toBe(initial[0]);
    expect(lastRows[4_999]).toBe(initial[4_999]);
    // 200 streamed words over 5,000 messages + 400 tools must finish fast (< 1.5s total)
    expect(streamMs).toBeLessThan(1_500);
  });

  test("hideRoutineTools does not merge routine tool calls across skipped system events", () => {
    const messages: ThreadMessage[] = [
      msg({ id: "msg_01J00000000000000000000010" as MessageId, authorType: "agent", authorId: agt, content: "", toolCalls: [tool("ok1"), tool("ok2")], createdAt: "2027-01-01T00:00:01.000Z" }),
      msg({ id: "msg_01J00000000000000000000011" as MessageId, authorType: "system", authorId: HANDOFF_RESULT_AUTHOR_ID, authorName: "Background chat", content: 'Background chat "Audit" (thr_01J00000000000000000000099) finished.', createdAt: "2027-01-01T00:00:02.000Z" }),
      msg({ id: "msg_01J00000000000000000000012" as MessageId, authorType: "agent", authorId: agt, content: "", toolCalls: [tool("bad1", { status: "failed", error: "boom" })], createdAt: "2027-01-01T00:00:03.000Z" }),
    ];
    const rows = timeline({ threadId: thr, messages, hideRoutineTools: true, developerMode: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "tools" });
    if (rows[0]?.kind === "tools") {
      expect(rows[0].group.calls.map((c) => c.id)).toEqual(["bad1"]);
    }
  });

  test("searchSnippet cleans truncated <helm_citations> JSON slices from FTS", () => {
    const ftsSlice = '…":"The single discrepancy of +$42.18 comes from batch EU-2026-03-B","comment":"Use the March 31 closing ra…';
    const clean = searchSnippet(ftsSlice, ["EU-2026-03-B"], 140);
    expect(clean).toContain("EU-2026-03-B");
    expect(clean).toContain("Use the March 31 closing");
    expect(clean).not.toContain('":"');
    expect(clean).not.toContain('"comment"');
  });
});

/* ========================================================================== */
/* 7. Slack mrkdwn, clean Markdown export/copy, model context & notices       */
/* ========================================================================== */

describe("C6 projections: Slack, exports, model context, and notices", () => {
  test("plainText(mode: slack) & markdownToSlack format Slack mrkdwn with UI fallback and no raw XML", () => {
    const ui = chatUi({ title: "Q1 Summary", fallback: "| Region | **Rev** |\n|---|---|\n| US | **$10k** |" });
    const c = tool("c1", { tool: "helm_show", output: `shown as ${ui.id}` });
    const content = [
      "## Update",
      "- **Done**: see [PR #42](https://github.com/org/repo/pull/42) and ~~old~~ `**keep**`",
      "",
      "<helm_point_context>",
      "Pointed at: Private screen",
      "</helm_point_context>",
    ].join("\n");
    const m = msg({
      authorType: "agent",
      content,
      toolCalls: [c],
      order: [{ text: content.length }, { tool: "c1" }],
      attachments: [{ id: "a1", kind: "file", name: "report.pdf", mimeType: "application/pdf", sizeBytes: 1024 }],
    });
    const out = plainText(messageParts(m, { uis: [ui] }), { mode: "slack" });
    expect(out).toContain("*Update*");
    expect(out).toContain("• *Done*: see <https://github.com/org/repo/pull/42|PR #42> and ~old~ `**keep**`");
    expect(out).toContain("*Q1 Summary*");
    expect(out).toContain("US · *$10k*");
    expect(out).toContain("_Attachment: report.pdf_");
    expect(out).not.toContain("<helm_point_context>");
    expect(out).not.toContain("Private screen");
    expect(markdownToSlack("```ts\nconst x = **not bold**;\n```")).toBe("```ts\nconst x = **not bold**;\n```");
  });

  test("plainText(mode: model) renders clean context (no raw XML) by default and omits when includeContext is false", () => {
    const m = msg({
      authorType: "owner",
      content: "Explain this\n\n<helm_point_context>\nPointed at: Billing\nURL: https://billing.test\nInvoice 99\n</helm_point_context>",
    });
    const parts = messageParts(m);
    const withCtx = plainText(parts, { mode: "model" });
    expect(withCtx).toContain("Explain this");
    expect(withCtx).toContain("[Context: Billing]");
    expect(withCtx).toContain("Invoice 99");
    expect(withCtx).not.toContain("<helm_point_context>");

    const noCtx = plainText(parts, { mode: "model", includeContext: false });
    expect(noCtx).toBe("Explain this");
    expect(noCtx).not.toContain("Invoice 99");

    expect(plainText(parts, { mode: "plain", maxLength: 8 })).toBe("Explain…");
  });

  test("exportChatMarkdown & copyMessageMarkdown emit clean ordered Markdown with redaction and no raw XML", () => {
    const ui = chatUi({ title: "Metrics", fallback: "- Users: **42**" });
    const c1 = tool("tc1", { tool: "read_file", input: { path: "a.ts" } });
    const c2 = tool("tc2", { tool: "read_file", input: { path: "a.ts" } });
    const cUi = tool("tcUi", { tool: "helm_show", output: `shown as ${ui.id}` });
    const owner = msg({
      id: "msg_01J00000000000000000000101" as MessageId,
      authorType: "owner",
      authorName: "Owner",
      content: "Check key sk-live-abcdefghijklmnopqrstuvwxyz1234\n\n<helm_point_context>\nPointed at: Dashboard\n</helm_point_context>",
      attachments: [{ id: "att1", kind: "file", name: "shot.png", mimeType: "image/png", sizeBytes: 4096 }],
      createdAt: "2027-01-01T10:00:00.000Z",
    });
    const p1 = "Before UI.";
    const p2 = "After UI.";
    const agent = msg({
      id: "msg_01J00000000000000000000102" as MessageId,
      authorType: "agent",
      authorName: "Helm",
      content: `${p1}${p2}`,
      toolCalls: [c1, c2, cUi],
      order: [{ text: p1.length }, { tool: "tc1" }, { tool: "tc2" }, { tool: "tcUi" }, { text: p2.length }],
      createdAt: "2027-01-01T10:01:00.000Z",
    });

    const exported = exportChatMarkdown({ title: "**Billing** chat", messages: [agent, owner], uis: [ui], includeTools: true });
    expect(exported).toStartWith("# Billing chat\n");
    expect(exported).not.toContain("sk-live-abcdef");
    expect(exported).not.toContain("<helm_point_context>");
    expect(exported).toContain("_Context: Dashboard_");
    expect(exported).toContain("_Attachment: shot.png (image/png, 4 KB)_");
    expect(exported).toContain("- Read a.ts ×2");
    expect(exported.indexOf("Before UI.")).toBeLessThan(exported.indexOf("### Metrics"));
    expect(exported.indexOf("### Metrics")).toBeLessThan(exported.indexOf("After UI."));

    const copied = copyMessageMarkdown(agent, { uis: [ui] });
    expect(copied).toBe("Before UI.\n\n- Users: **42**\n\nAfter UI.");
  });

  test("canonical notification texts strip task keys, redact errors, and never leak secret titles", () => {
    const tMain = thread({ kind: "role_main", title: "Helm" });
    expect(threadNotices({ thread: tMain })).toEqual({
      shortTitle: "Helm",
      replyReady: "Your reply is ready in Chat",
      waiting: "Waiting for you · Helm",
      handoffFailed: "Background work needs attention in Chat",
    });

    const task: Task = {
      id: "task_01J00000000000000000000009" as TaskId,
      key: "T-9",
      title: "Fix login",
      description: "",
      status: "working",
      domain: "engineering",
      priority: "normal",
      assigneeRoleIds: [],
      threadId: thr,
      labels: [],
      createdBy: "owner",
      createdAt: "2027-01-01T09:00:00.000Z",
      updatedAt: "2027-01-01T10:00:00.000Z",
    };
    const tTask = thread({ kind: "task_thread", taskId: task.id, title: "T-9: Fix login" });
    expect(threadNotices({ thread: tTask, task })).toMatchObject({
      shortTitle: "Fix login",
      replyReady: "Reply ready · Fix login",
      waiting: "Waiting for you · Fix login",
    });
    expect(waitingNoticeText({ thread: tTask, task })).toBe("Waiting for you · Fix login");
    expect(waitingNoticeText()).toBe("Waiting for you");

    const failed = failedRunNoticeText("**Auth failed** with sk-live-abcdefghijklmnopqrstuvwxyz1234");
    expect(failed).toStartWith("Agent run failed: Auth failed with ");
    expect(failed).not.toContain("**");
    expect(failed).not.toContain("sk-live-abcdef");
    expect(failedRunNoticeText()).toBe("Agent run failed: unknown error");
    expect(missedRunNoticeText("Laptop offline")).toBe("Missed: Laptop offline");
    expect(missedRunNoticeText("")).toBeUndefined();
    expect(runNoticeText({ run: run({ status: "completed" }), thread: tTask, task })).toBe("Reply ready · Fix login");
  });
});

describe("chat-view linear-time safety & 20,000-input fuzz", () => {
  test("exact ReDoS triggers (including 900 KB thread-changes payload) take linear time", () => {
    const triggers: [string, string][] = [
      // Exact payload from packages/core/src/__tests__/thread-changes.test.ts that hung redactChatDebugText
      ["900 KB run of word chars", "x".repeat(900_000)],
      ["200 KB hyphenated word run (diag-log key=value)", "a-".repeat(100_000)],
      ["200 KB dotted word run (diag-log email)", "a.".repeat(100_000)],
      ["200 KB unclosed PEM headers", "-----BEGIN PRIVATE KEY-----".repeat(8_000)],
      ["200 KB unclosed emphasis *a*b", " *a*b".repeat(40_000)],
      ["200 KB unclosed emphasis _a_b", " _a_b".repeat(40_000)],
      ["200 KB unclosed [ before stray ] and ](url)", `${"[".repeat(100_000)}a]b](https://example.com)`],
      ["200 KB broken Slack links with trailing )", `${"[a](https://example.com ".repeat(8_000)})`],
      ["200 KB unclosed <helm_foo> tags", "<helm_foo>".repeat(20_000)],
      ["200 KB decreasing backtick runs", Array.from({ length: 600 }, (_, i) => `${"`".repeat(600 - i)}a`).join(" ")],
      ["200 KB nested headings & trailing hashes", `# ${"# ".repeat(100_000)}`],
      ["200 KB trailing dots/quotes for cleanChatTitle", `${'"'.repeat(100_000)}Title${".".repeat(100_000)}x`],
      ["200 KB trailing spaces for blockquote", `${" ".repeat(200_000)}x`],
      ["200 KB table separator with bad tail", `${"| --- ".repeat(33_000)}| bad`],
      ["200 KB fenced code unclosed", `\`\`\`ts\n${"const x = 1; ".repeat(15_000)}`],
    ];

    for (const [label, input] of triggers) {
      const m = msg({ content: input });
      const t0 = performance.now();
      const parts = messageParts(m);
      plainText(parts, { mode: "plain", redact: true });
      plainText(parts, { mode: "slack", redact: true });
      plainText(parts, { mode: "copy", redact: true });
      plainText(parts, { mode: "model" });
      searchSnippet(input, ["needle"]);
      cleanChatTitle(input);
      redactDiagText(input);
      redactChatDebugText(input);
      const elapsed = performance.now() - t0;
      // Quadratic work on these sizes takes a minute, also on a fast machine; linear work passes on a slow one.
      expect(elapsed, `${label} took ${elapsed.toFixed(1)}ms`).toBeLessThan(1_500);
    }
  });

  test("20,000 random nasty texts each complete across all text functions", () => {
    // Deterministic xorshift32 PRNG so CI is 100% reproducible.
    let seed = 0x9e3779b9;
    const next = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };
    const pick = <T,>(arr: readonly T[]): T => arr[next() % arr.length]!;

    const tokens = [
      "**", "__", "~~", "*", "_", "`", "```", "~~~", "[", "]", "![", "](", ")", "(",
      "| --- |", "|", "> ", "# ", "- [x] ", "---", "\n", " ", "x", "a-b", "a.b",
      "<helm_point_context>", "</helm_point_context>", "<helm_citations>", "<helm_unknown>",
      "</helm_weird>", "[Browser Tab #1: T — https://example.com]\n\n",
      "password=", "api_key:", "https://example.com/a(b)?k=1", "user@example.com",
      "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----", '"', "'", ".", "…",
    ] as const;

    const total = 20_000;
    let maxMs = 0;
    let worstIdx = -1;

    for (let i = 0; i < total; i++) {
      let text: string;
      if (i % 500 === 0) {
        // 40 huge 200 KB single-line nasty payloads mixed into the 20,000 run
        const chunk = `${pick(tokens)}${pick(tokens)}${pick(tokens)}${pick(tokens)}`;
        const repeats = Math.ceil(200_000 / Math.max(1, chunk.length));
        text = chunk.repeat(repeats).slice(0, 200_000);
      } else {
        const count = 4 + (next() % 40);
        let buf = "";
        for (let k = 0; k < count; k++) buf += pick(tokens);
        text = buf;
      }

      const t0 = performance.now();
      const parts = messageParts(msg({ content: text }));
      const fn = i % 7;
      if (fn === 0) plainText(parts, { mode: "plain", redact: true });
      else if (fn === 1) plainText(parts, { mode: "slack", redact: true });
      else if (fn === 2) plainText(parts, { mode: "copy", redact: true });
      else if (fn === 3) plainText(parts, { mode: "model" });
      else if (fn === 4) stripMarkdown(text);
      else if (fn === 5) markdownToSlack(text);
      else {
        searchSnippet(text, ["x"]);
        cleanChatTitle(text);
      }
      const elapsed = performance.now() - t0;
      if (elapsed > maxMs) {
        maxMs = elapsed;
        worstIdx = i;
      }
      expect(elapsed, `fuzz case #${i} (len=${text.length}) took ${elapsed.toFixed(1)}ms`).toBeLessThan(1_000);
    }

    expect(worstIdx).toBeGreaterThanOrEqual(0);
    expect(maxMs).toBeLessThan(1_000);
  });
});
