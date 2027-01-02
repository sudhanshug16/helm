/**
 * Unified mobile chat rendering (Step C3):
 * - Shared view model (`chat-view.ts`): context/citation chips, no raw `<helm_*>` XML, GFM tables/tasks/strike/images/helm://,
 *   folded steps with `×N` repeats, inline `UiPart` stub, moved/failed/missed/handoff/usage rows.
 * - Active background work & pinned secret cards (with Show/Hide + reassurance caption) above composer.
 * - "Send now" (`steer`) vs "Wait" (`followup`) while a turn is running.
 * - Chat list filters out child handoffs, groups "Needs you", strips raw XML/Markdown from previews & search.
 * - Pre-existing stored phone SQLite DB (without `order` or `chat_uis`) loads cleanly.
 * - Long chat (250 messages) streaming benchmark: 0 historical Markdown re-parses per streamed word.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { resetNative } from "./helpers/native-mocks";
import { createElement } from "react";
import {
  HANDOFF_RESULT_AUTHOR_ID, newId,
  type ChatUi, type MessageDelivery, type PodId, type ThreadId, type ThreadMessage, type ToolCall,
} from "@helm/protocol";
import { FakeSocket, healthFixture, installRpc, messageFixture, runFixture, secretFixture, threadFixture } from "./helpers/fixtures";
import { openSql } from "./helpers/sql";
import { ChatStore } from "../lib/chat-store";

setDefaultTimeout(30_000);

const { ThreadConversation, clearMarkdownCache, markdownParseStats } = await import("../components/chat");
const { default: ChatTab } = await import("../../app/(tabs)/chat");
const { outbox, pod, streamStore } = await import("../lib/helm");

const originalSocket = globalThis.WebSocket;
let screen: Awaited<ReturnType<typeof openScreen>> | undefined;
let rpc: ReturnType<typeof installRpc> | undefined;

beforeEach(() => {
  resetNative();
  clearMarkdownCache();
  FakeSocket.instances = [];
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
});

afterEach(async () => {
  await screen?.close();
  screen = undefined;
  outbox.stop();
  outbox.getEntries().forEach((entry) => outbox.discard(entry.id));
  streamStore.stop();
  await pod.forget();
  pod.stop();
  rpc?.restore();
  rpc = undefined;
  globalThis.WebSocket = originalSocket;
});

async function until(check: () => boolean, label = "condition") {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}. Screen: ${screen?.text().slice(-400)}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("renders rich conversation via chat-view: chips, citations, GFM, folded steps ×2, UiPart, handoff, moved, pinned secrets & background work", async () => {
  const threadId = newId("thread") as ThreadId;
  const podA = newId("pod") as PodId;
  const podB = newId("pod") as PodId;
  const childActiveId = newId("thread") as ThreadId;
  const childDoneId = newId("thread") as ThreadId;
  const runId = newId("run");
  const uiId = newId("chatUi");

  const ownerMsg = messageFixture({
    threadId,
    authorType: "owner",
    authorName: "Owner",
    createdAt: "2027-01-02T00:58:00.000Z",
    content: [
      "[Browser Tab #4 (Billing Dashboard): Invoices — Q4 — https://billing.example.com/invoices]",
      "",
      "<helm_citations>",
      JSON.stringify([{ text: "Three invoices show a $420 fee delta after the Nov 14 tariff update.", comment: "Double-check INV-1042 specifically — is that tax or FX?" }]),
      "</helm_citations>",
      "",
      "Compare **INV-1042** against Stripe payouts, flag any ~~manual overrides~~ FX deltas, and give me the fix script.",
      "",
      "<helm_point_context>",
      'Pointed at: Billing Portal · "INV-1042 · Acme Co · $12,400.00"',
      'Source: Billing Portal · window "Invoices — Q4"',
      "</helm_point_context>",
    ].join("\n"),
    attachments: [{ id: "att_1", kind: "file", name: "q4-invoices.csv", sizeBytes: 94 }],
  });

  const repeatedSearch: ToolCall = {
    id: "tc_s1", tool: "search.files", status: "succeeded",
    input: { path: "ledger/" }, output: "3 matches",
    startedAt: "2027-01-02T00:58:01.000Z", finishedAt: "2027-01-02T00:58:01.200Z",
  };
  const agentMsg = messageFixture({
    threadId,
    runId,
    podId: podA,
    authorType: "agent",
    authorName: "Helm",
    createdAt: "2027-01-02T00:58:10.000Z",
    toolCalls: [
      { id: "tc_r1", tool: "read_file", status: "succeeded", input: { path: "invoices/q4-invoices.csv" }, output: "ok" },
      repeatedSearch,
      { ...repeatedSearch, id: "tc_s2" },
      { id: "tc_sh", tool: "shell.exec", status: "succeeded", exitCode: 2, input: { command: "bun scripts/check-ledger.ts --strict" }, output: "delta" },
      { id: "tc_blk", tool: "stripe.refund", status: "blocked", input: { charge: "ch_1042" }, error: "Not allowed" },
      { id: "tc_ui", tool: "helm_show", status: "succeeded", input: { title: "Delta Breakdown" }, output: `shown as ${uiId}` },
    ],
    content: [
      "## Invoice Reconciliation Summary",
      "",
      "Checked `q4-invoices.csv` for [INV-1042](https://billing.example.com/inv/1042), cross-linked with [Main](helm://chat/thread/thr_01MAIN) and [#billing](slack://channel?team=T1&id=C1):",
      "",
      "| Invoice | Customer | Delta | Status |",
      "| --- | --- | ---: | --- |",
      "| INV-1042 | Acme Co | **+$420** | FX drift |",
      "| INV-1044 | Northwind | ~~$15~~ $0 | Waived |",
      "",
      "- [x] Verify Stripe payout batch `po_9f2a`",
      "- [ ] Post credit memo for **Acme Co** ($420)",
    ].join("\n"),
  });

  const movedMsg = messageFixture({
    threadId,
    runId,
    podId: podB,
    authorType: "agent",
    authorName: "Helm",
    createdAt: "2027-01-02T00:58:20.000Z",
    content: "Continued on backup machine.",
  });

  const handoffEventMsg = messageFixture({
    threadId,
    authorType: "system",
    authorId: HANDOFF_RESULT_AUTHOR_ID,
    authorName: "System",
    createdAt: "2027-01-02T00:58:30.000Z",
    content: `Background chat "Stripe payout verification" (${childDoneId}) finished.\n\nAll payouts matched.`,
  });

  const ui: ChatUi = {
    id: uiId,
    threadId,
    runId,
    toolCallId: "tc_ui",
    title: "Delta Breakdown",
    fallback: "Total drift: **+$420** across 1 invoice.",
    kind: "blocks",
    payload: { blocks: [] },
    createdAt: "2027-01-02T00:58:09.000Z",
  };

  const completedRun = runFixture({
    id: runId,
    threadId,
    podId: podB,
    status: "completed",
    inputTokens: 10_000,
    cachedTokens: 2_200,
    outputTokens: 2_000,
  });

  const childActiveThread = threadFixture({
    id: childActiveId,
    parentThreadId: threadId,
    title: "Check webhook retry logs",
    handoff: { originRunId: runId, skill: "general", effort: "medium" },
  });
  const childActiveRun = runFixture({
    threadId: childActiveId,
    status: "running",
    summary: "Inspecting Stripe webhook deliveries...",
  });
  const secretReq = secretFixture({
    threadId,
    title: "Stripe Live API Key",
    reason: "Needed to issue the $420 credit memo for INV-1042.",
    fields: [{ name: "apiKey", label: "Restricted key", secret: true, required: true, placeholder: "rk_live_..." }],
  });

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "threads.messages": () => ({ items: [handoffEventMsg, movedMsg, agentMsg, ownerMsg] }),
    "runs.list": () => ({ items: [completedRun, childActiveRun] }),
    "chats.uis": () => ({ items: [ui] }),
    "threads.changes": () => ({
      full: true,
      threads: [threadFixture({ id: threadId }), childActiveThread],
      messages: [handoffEventMsg, movedMsg, agentMsg, ownerMsg],
      runs: [completedRun, childActiveRun],
      cursor: { [podA]: 1 },
      more: false,
      behind: {},
    }),
    "threads.list": () => ({ items: [threadFixture({ id: threadId }), childActiveThread] }),
    "secrets.requests.list": () => ({ items: [secretReq] }),
    "threads.markRead": () => ({ ok: true }),
    "mesh.pods.list": () => ({
      pods: [
        { id: podA, name: "desk-mac", status: "online", baseUrl: "http://100.64.0.1:4242", capabilities: { os: "macos", arch: "arm64" }, lastHeartbeatAt: "2027-01-02T00:58:00.000Z", version: "1" },
        { id: podB, name: "cloud-pod", status: "online", baseUrl: "http://100.64.0.2:4242", capabilities: { os: "linux", arch: "arm64" }, lastHeartbeatAt: "2027-01-02T00:58:00.000Z", version: "1" },
      ],
      computers: [{ podId: podA, online: true }, { podId: podB, online: true }],
    }),
  });

  await pod.addPod("https://helm.example", "token");
  streamStore.start();
  pod.start();
  await until(() => pod.getSnapshot().state === "online", "pod online");
  await streamStore.refreshSummary();

  screen = await openScreen(createElement(ThreadConversation, { threadId, roleName: "Helm" }));
  await until(() => screen!.text().includes("Invoice Reconciliation Summary") && screen!.text().includes("Delta Breakdown"), "agent reply and inline UI");

  const rendered = screen.text();
  // Never leaks raw XML tags or raw pipe table delimiters.
  expect(rendered).not.toContain("<helm_point_context>");
  expect(rendered).not.toContain("<helm_citations>");
  expect(rendered).not.toContain("[Browser Tab #4");
  expect(rendered).not.toContain("| --- |");
  expect(rendered).not.toContain("tool call");

  // Context chips, citation, table, tasks, UiPart stub, moved note, handoff event.
  expect(rendered).toContain("Billing Dashboard");
  expect(rendered).toContain("Pointed at");
  expect(rendered).toContain("Three invoices show a $420 fee delta");
  expect(rendered).toContain("Double-check INV-1042 specifically");
  expect(rendered).toContain("INV-1042");
  expect(rendered).toContain("FX drift");
  expect(rendered).toContain("Delta Breakdown");
  expect(rendered).toContain("Total drift:");
  expect(rendered).toContain("Went on on cloud-pod after desk-mac went offline");
  expect(rendered).toContain("Stripe payout verification finished");
  // Token count lives in the long-press menu rather than cluttering every message row.
  expect(rendered).not.toContain("14.2k tok");
  const lastAssistant = screen.labelled("Assistant message:", "")[1] ?? [...document.querySelectorAll<HTMLElement & { longPress?: () => void }>("[aria-label]")].find((el) => el.getAttribute("aria-label")?.includes("Continued on backup machine"));
  expect(lastAssistant?.longPress).toBeDefined();
  lastAssistant!.longPress!();
  await until(() => screen!.text().includes("14.2k tokens"), "token usage in long-press menu");
  expect(screen.text()).toContain("cloud-pod");

  // Folded steps summary (5 non-UI steps: read + 2x search + shell exit 2 + blocked refund).
  expect(rendered).toContain("5 steps · 1 not allowed · 1 exited with an error");
  // Expand the folded steps and verify repeated search is folded into ×2.
  const stepsBtn = [...document.querySelectorAll<HTMLElement & { press?: () => void }>("[aria-label]")]
    .find((el) => el.getAttribute("aria-label")?.startsWith("5 steps"));
  expect(stepsBtn?.press).toBeDefined();
  stepsBtn!.press!();
  await until(() => screen!.text().includes("×2"), "folded repeat count ×2");

  // Pinned background work and pinned secret card with Show/Hide toggle and reassurance caption.
  expect(rendered).toContain("Check webhook retry logs");
  expect(rendered).toContain("Stripe Live API Key");
  expect(rendered).toContain("never sent to the model or written to chat");
  expect(screen.labelled("Show Restricted key")).toHaveLength(1);
});

test("composer shows Stop when empty during a run, Send now when typing, and Wait until done on long-press", async () => {
  const threadId = newId("thread") as ThreadId;
  const activeRun = runFixture({ threadId, status: "running" });
  const sentDeliveries: (MessageDelivery | undefined)[] = [];

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "threads.messages": () => ({ items: [] }),
    "runs.list": () => ({ items: [activeRun] }),
    "chats.uis": () => ({ items: [] }),
    "threads.markRead": () => ({ ok: true }),
    "mesh.pods.list": () => ({ pods: [] }),
    "threads.send": (params) => {
      const input = params as { content: string; delivery?: MessageDelivery };
      sentDeliveries.push(input.delivery);
      return { message: messageFixture({ threadId, authorType: "owner", content: input.content }) };
    },
  });

  await pod.addPod("https://helm.example", "token");
  streamStore.start();
  outbox.start();
  pod.start();
  await until(() => pod.getSnapshot().state === "online", "pod online");
  streamStore.handle({ type: "run.started", run: activeRun });

  screen = await openScreen(createElement(ThreadConversation, { threadId, roleName: "Helm" }));
  await until(() => screen!.labelled("Stop").length >= 1, "stop button while running with empty field");

  // Typing replaces Stop with Send now (delivery: "steer").
  const input = document.querySelector<HTMLElement & { type?: (v: string) => void }>('[data-view="TextInput"]')!;
  input.type!("Steer now");
  await until(() => input.dataset.value === "Steer now" && screen!.labelled("Send now").length === 1, "first draft");
  screen.labelled("Send now")[0]!.press!();
  await until(() => sentDeliveries.length === 1, "first send");
  expect(sentDeliveries[0]).toBe("steer");

  // Long-press Send now opens menu with "Wait until done" -> sends with delivery: "followup".
  input.type!("Wait after");
  await until(() => input.dataset.value === "Wait after" && screen!.labelled("Send now").length === 1, "second draft");
  screen.labelled("Send now")[0]!.longPress!();
  await until(() => screen!.labelled("Wait until done").length === 1, "wait menu item");
  screen.labelled("Wait until done")[0]!.press!();
  await until(() => sentDeliveries.length === 2, "second send");
  expect(sentDeliveries[1]).toBe("followup");
});

test("Chat list hides child handoff threads, groups Needs you first, and strips raw XML from previews", async () => {
  const mainThread = threadFixture({
    title: "Reconcile Q4 billing",
    firstQuestion: "<helm_point_context>\nPointed at: Sheet\n</helm_point_context>\nCompare **INV-1042** totals",
  });
  const childHandoff = threadFixture({
    parentThreadId: mainThread.id,
    title: "Check webhook retry logs",
    handoff: { originRunId: newId("run"), skill: "general", effort: "low" },
  });
  const regularThread = threadFixture({ title: "Morning brief", firstQuestion: "Summarize today" });
  const secretReq = secretFixture({ threadId: mainThread.id, title: "API key" });

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "agents.list": () => ({ roles: [] }),
    "threads.changes": () => ({ full: true, threads: [childHandoff, mainThread, regularThread], messages: [], runs: [], cursor: { pod_a: 1 }, more: false, behind: {} }),
    "threads.list": () => ({ items: [childHandoff, mainThread, regularThread] }),
    "threads.messages": () => ({ items: [] }),
    "runs.list": () => ({ items: [] }),
    "secrets.requests.list": () => ({ items: [secretReq] }),
    "mesh.pods.list": () => ({ pods: [] }),
  });

  await pod.addPod("https://helm.example", "token");
  streamStore.start();
  pod.start();
  await until(() => pod.getSnapshot().state === "online", "pod online");
  await streamStore.refreshSummary();

  screen = await openScreen(createElement(ChatTab));
  await until(() => screen!.text().includes("Reconcile Q4 billing"), "chat list loaded");

  const text = screen.text();
  // Child handoff is hidden from the list.
  expect(text).not.toContain("Check webhook retry logs");
  // Raw XML is never shown in previews.
  expect(text).not.toContain("<helm_point_context>");
  // Waiting chat is grouped under "Needs you" above regular chats.
  expect(text).toContain("Needs you");
  expect(text.indexOf("Reconcile Q4 billing")).toBeLessThan(text.indexOf("Morning brief"));
});

test("pre-existing phone SQLite database (no chat_uis table, no message order) loads cleanly", () => {
  const sql = openSql();
  // Simulate pre-C3 phone database schema before `chat_uis` existed.
  sql.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE threads (id TEXT PRIMARY KEY, status TEXT NOT NULL, unread INTEGER NOT NULL, updated_at TEXT NOT NULL, paged INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
    CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_at TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE runs (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE outbox (id TEXT PRIMARY KEY, json TEXT NOT NULL);
  `);
  const legacyThread = threadFixture({ title: "Legacy chat" });
  const legacyMsg = messageFixture({
    threadId: legacyThread.id,
    authorType: "owner",
    content: "[Browser Tab #1 (Docs): Guide — https://docs.example.com]\n\nLegacy question",
  });
  // Ensure `order` is absent like v0.2.25 rows.
  delete (legacyMsg as { order?: unknown }).order;
  sql.run("INSERT INTO threads (id, status, unread, updated_at, paged, json) VALUES (?, ?, ?, ?, ?, ?)",
    [legacyThread.id, "active", 0, legacyThread.updatedAt, 1, JSON.stringify(legacyThread)]);
  sql.run("INSERT INTO messages (id, thread_id, created_at, json) VALUES (?, ?, ?, ?)",
    [legacyMsg.id, legacyThread.id, legacyMsg.createdAt, JSON.stringify(legacyMsg)]);

  const store = new ChatStore(sql);
  expect(store.durable).toBe(true);
  expect(store.thread(legacyThread.id)?.title).toBe("Legacy chat");
  expect(store.messages(legacyThread.id)).toHaveLength(1);
  expect(store.messages(legacyThread.id)[0]!.content).toContain("Legacy question");
  expect(store.uis(legacyThread.id)).toEqual([]);
  sql.close();
});

test("long chat streaming benchmark: 0 historical Markdown re-parses per streamed word", async () => {
  const threadId = newId("thread") as ThreadId;
  const run = runFixture({ threadId, status: "running" });
  const baseMs = Date.parse("2027-01-01T12:00:00.000Z");

  // 250 historical messages with rich Markdown (tables, code, lists).
  const history: ThreadMessage[] = Array.from({ length: 250 }, (_, i) => messageFixture({
    threadId,
    authorType: i % 2 === 0 ? "owner" : "agent",
    authorName: i % 2 === 0 ? "Owner" : "Helm",
    createdAt: new Date(baseMs + i * 1000).toISOString(),
    content: i % 2 === 0
      ? `Question ${i}: check **row ${i}** with \`item_${i}\``
      : `### Answer ${i}\n\n| Key | Val |\n| --- | ---: |\n| k${i} | ${i * 10} |\n\n- [x] Verified step ${i}`,
  })).reverse(); // newest first like `threads.messages`

  rpc = installRpc({
    "system.health": () => healthFixture(),
    "threads.messages": () => ({ items: history }),
    "runs.list": () => ({ items: [run] }),
    "chats.uis": () => ({ items: [] }),
    "threads.markRead": () => ({ ok: true }),
    "mesh.pods.list": () => ({ pods: [] }),
  });

  await pod.addPod("https://helm.example", "token");
  streamStore.start();
  pod.start();
  await until(() => pod.getSnapshot().state === "online", "pod online");

  screen = await openScreen(createElement(ThreadConversation, { threadId, roleName: "Helm" }));
  await until(() => screen!.text().includes("Answer 249"), "250 history messages rendered");

  // Now reset parse counters and stream 60 words into a live reply.
  const messageId = newId("message");
  streamStore.handle({ type: "run.started", run });
  markdownParseStats.reset();

  const durationsMs: number[] = [];
  const words = 60;
  for (let w = 0; w < words; w++) {
    const t0 = performance.now();
    streamStore.handle({
      type: "message.delta",
      threadId,
      runId: run.id,
      messageId,
      delta: `word${w} `,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    durationsMs.push(performance.now() - t0);
  }
  await until(() => screen!.text().includes(`word${words - 1}`), "last streamed word");

  const sorted = [...durationsMs].sort((a, b) => a - b);
  const medianMs = sorted[Math.floor(sorted.length / 2)]!;
  const p95Ms = sorted[Math.floor(sorted.length * 0.95)]!;
  console.log(
    `[C3 benchmark] 250 historical msgs + ${words} streamed words: ` +
    `blockParses=${markdownParseStats.blocks} (<= ${words}, 0 history re-parses), ` +
    `median=${medianMs.toFixed(2)}ms, p95=${p95Ms.toFixed(2)}ms`,
  );

  // If historical messages had re-parsed on every word, blockParses would be 250 * 60 = 15,000!
  // With WeakMap timeline history caching + memoized rows + LRU Markdown cache, it is at most 1 per word.
  // Judge by work done (re-parse count), not wall-clock time on slow CI machines.
  expect(markdownParseStats.blocks).toBeLessThanOrEqual(words + 2);
}, 20_000);

test("chats.uiAction on phone: form action asks for confirmation and executes when confirmed", async () => {
  const threadId = newId("thread");
  const uiId = newId("chatUi");
  const toolCallId = "tc_form_ui";
  const ui: ChatUi = {
    id: uiId,
    threadId,
    toolCallId,
    title: "Post Adjustment",
    kind: "blocks",
    fallback: "Adjustment form for EU-2026-03-B.",
    payload: {
      blocks: [
        {
          type: "form",
          title: "Journal Entry",
          submitLabel: "Post Entry",
          action: "post_journal",
          fields: [{ name: "batch", label: "Batch", type: "text", defaultValue: "EU-2026-03-B", required: true }],
        },
      ],
      actions: [{ name: "post_journal", server: "finance", tool: "create_entry", confirm: true }],
    },
    createdAt: "2026-06-01T10:00:00.000Z",
  };
  const reply = messageFixture({
    threadId,
    authorType: "agent",
    authorName: "Helm",
    content: "Review and post below.",
    toolCalls: [{ id: toolCallId, tool: "helm_show", input: { title: ui.title }, status: "succeeded", output: `shown as ${uiId}` }],
    order: [{ text: 22 }, { tool: toolCallId }],
  });

  const actionCalls: Array<Record<string, unknown>> = [];
  rpc = installRpc({
    "system.health": () => healthFixture(),
    "threads.messages": () => ({ items: [reply] }),
    "runs.list": () => ({ items: [] }),
    "chats.uis": () => ({ items: [ui] }),
    "chats.uiAction": (params) => {
      const p = params as { uiId: string; action: string; arguments: Record<string, unknown>; confirmed: boolean };
      actionCalls.push(p);
      if (!p.confirmed) {
        return { status: "confirm_required", summary: { action: p.action, server: "finance", tool: "create_entry", arguments: p.arguments, readOnly: false } };
      }
      return { status: "ok", result: { entryId: "je_42" } };
    },
    "threads.markRead": () => ({ ok: true }),
    "mesh.pods.list": () => ({ pods: [] }),
  });

  await pod.addPod("https://helm.example", "token");
  streamStore.start();
  pod.start();
  await until(() => pod.getSnapshot().state === "online", "pod online");

  screen = await openScreen(createElement(ThreadConversation, { threadId, roleName: "Helm" }));
  await until(() => screen!.text().includes("Post Adjustment") && screen!.labelled("Post Entry").length > 0, "form UI rendered");

  screen!.labelled("Post Entry")[0]!.press!();
  await until(() => actionCalls.length === 1 && screen!.text().includes("finance / create_entry"), "confirmation modal");
  expect(actionCalls[0]).toEqual({ uiId, action: "post_journal", arguments: { batch: "EU-2026-03-B" }, confirmed: false });
  expect(screen!.text()).toContain("EU-2026-03-B");

  screen!.labelled("Confirm")[0]!.press!();
  await until(() => actionCalls.length === 2 && screen!.text().includes("Done: “post_journal”."), "action completed");
  expect(actionCalls[1]).toEqual({ uiId, action: "post_journal", arguments: { batch: "EU-2026-03-B" }, confirmed: true });
});
