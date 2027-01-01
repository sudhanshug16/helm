import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import {
  ACP_DEFAULT_ALLOWED_TOOLS,
  CHAT_UI_INLINE_MAX_BYTES,
  CHAT_UI_MAX_BLOCKS,
  CHAT_UI_MAX_PAYLOAD_BYTES,
  helmAgentTemplate,
  liveParts,
  messageParts,
  newId,
  orderFromLive,
  type AgentRoleTemplate,
  type ChatUi,
  type HelmStreamEvent,
  type LiveMessage,
  type MessageId,
  type RunId,
  type ThreadId,
  type ThreadMessage,
  type ToolCall,
} from "@helm/protocol";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ClaudeCliRunner } from "../acp/claude-cli";
import { CodexAppServerRunner } from "../acp/codex-app-server";
import { newCursor, promptTurn } from "../acp/prompt";
import { chatUiBlobAttachmentId, HELM_SHOW_PROMPT_RULE } from "../agents/chat-ui-tools";
import { cutReply, OrderTracker } from "../agents/tool-call-stream";
import { postEarlierPart } from "../continuity/earlier-part";
import { liveDifference, RunRecorder } from "../continuity/recorder";
import { EventHub } from "../stream/event-hub";
import { silentLogger } from "../util/log";
import { cleanupDirs, openStream, ownAccess, startDaemon, until } from "./helpers";

const MOCK_CODEX = join(import.meta.dir, "fixtures", "mock-codex-app-server.ts");
const MOCK_ACP = join(import.meta.dir, "fixtures", "mock-acp-agent.ts");

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
  cleanupDirs();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Reconstruct the final `LiveMessage` for `messageId` purely from streamed `message.delta` / `message.tool_call` frames. */
function assembleLive(events: readonly HelmStreamEvent[], messageId: MessageId, uis?: readonly ChatUi[]): LiveMessage {
  let threadId = "" as ThreadId;
  let runId = "" as RunId;
  let text = "";
  const tools = new Map<string, { at: number; call: ToolCall }>();
  for (const e of events) {
    if (e.type === "message.delta" && e.messageId === messageId) {
      threadId = e.threadId;
      runId = e.runId;
      expect(e.offset).toBe(text.length);
      expect(e.partIndex).toBeGreaterThanOrEqual(0);
      text += e.delta;
    } else if (e.type === "message.tool_call" && e.messageId === messageId) {
      threadId = e.threadId;
      runId = e.runId;
      const prev = tools.get(e.toolCall.id);
      const at = prev?.at ?? e.at ?? text.length;
      expect(e.at).toBe(at);
      expect(e.partIndex).toBeGreaterThanOrEqual(0);
      tools.set(e.toolCall.id, { at, call: e.toolCall });
    }
  }
  const toolList = [...tools.values()];
  const order = orderFromLive(text.length, toolList);
  return {
    threadId,
    runId,
    messageId,
    text,
    tools: toolList,
    ...(order.length ? { order } : {}),
    ...(uis?.length ? { uis: [...uis] } : {}),
  };
}

/** Strip transient timestamps/extra metadata when comparing live vs stored parts by structure and content. */
function stripVolatile(parts: ReturnType<typeof messageParts>) {
  return parts.map((p) => {
    if (p.kind === "tool") {
      return { kind: "tool", id: p.call.id, tool: p.call.tool, status: p.call.status, output: p.call.output, error: p.call.error };
    }
    if (p.kind === "ui") {
      return { kind: "ui", uiId: p.ui.id, title: p.ui.title, kindName: p.ui.kind, callId: p.call?.id };
    }
    return p;
  });
}

describe("live parts equal stored parts across every harness", () => {
  test("direct API: interleaved text → tool → text → tool → text", async () => {
    let step = 0;
    const t = await startDaemon({
      script: () => {
        step++;
        if (step === 1) {
          return { text: "First I check tasks.", toolCalls: [{ id: "tc_1", name: "helm_task_list", input: {} }] };
        }
        if (step === 2) {
          return { text: "Now checking another tool.", toolCalls: [{ id: "tc_2", name: "helm_task_list", input: {} }] };
        }
        return { text: "All done." };
      },
    });
    cleanups.push(() => t.stop());

    const events: HelmStreamEvent[] = [];
    t.daemon.hub.subscribe((f) => events.push(f.event));

    const { runId, threadId } = await t.rpc("run.dispatch", { agent: "helm", content: "Check twice" });
    expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");

    const stored = t.daemon.core.threads.transcript(threadId).find((m) => m.runId === runId && m.authorType === "agent")!;
    expect(stored).toBeDefined();
    expect(stored.order).toEqual([
      { text: "First I check tasks.".length },
      { tool: "tc_1" },
      { text: "\n\nNow checking another tool.".length },
      { tool: "tc_2" },
      { text: "\n\nAll done.".length },
    ]);

    const live = assembleLive(events, stored.id);
    expect(stripVolatile(liveParts(live))).toEqual(stripVolatile(messageParts(stored)));
    expect(messageParts(stored).map((p) => p.kind)).toEqual(["text", "tool", "text", "tool", "text"]);
  });

  test("claude-cli: liveParts at end equals messageParts of stored message", async () => {
    const work = tempDir("helm-order-claude-");
    const mockScript = join(work, "mock-claude.js");
    writeFileSync(
      mockScript,
      `const rl = require("node:readline").createInterface({ input: process.stdin });
rl.once("line", () => {
  const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  emit({ type: "system", subtype: "init", session_id: "00000000-0000-4000-8000-000000000001", model: "opus", claude_code_version: "2.1.300" });
  emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "text", text: "" } } });
  emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Let me check." } } });
  emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "git status" } } } });
  emit({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "Let me check." }, { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "git status" } }] } });
  emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: false, content: "On branch main" }] } });
  emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "text", text: "" } } });
  emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "All clean." } } });
  emit({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "All clean." }] } });
  emit({ type: "result", subtype: "success", is_error: false, result: "All clean.", session_id: "00000000-0000-4000-8000-000000000001", total_cost_usd: 0.01, stop_reason: "end_turn" });
  rl.close();
});
`,
    );
    const bin = join(work, "mock-claude");
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`);
    chmodSync(bin, 0o755);
    const core = new HelmCore();
    const hub = new EventHub();
    const events: HelmStreamEvent[] = [];
    hub.subscribe((f) => events.push(f.event));

    const role = core.upsertRole({
      role: {
        ...helmAgentTemplate(),
        slug: "claude-order",
        modelConfig: { provider: "acp", model: "opus", acpPreset: "claude-acp", acpCwd: work },
      },
    }).role;
    const thread = core.createThread({ roleId: role.id, title: "claude order" });
    core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "Is the repo clean?", wake: false });
    const run = core.startRun({ agentId: role.id, threadId: thread.id, targetPodId: core.podId });

    const runner = new ClaudeCliRunner({
      core,
      hub,
      logger: silentLogger,
      command: bin,
      mcpUrl: () => "http://127.0.0.1:9/mcp",
      ownerToken: "owner-secret",
      clientVersion: "test",
      access: ownAccess({ PATH: process.env.PATH, HOME: work, MOCK_CLAUDE_LOG: join(work, "claude.log") }),
    });
    cleanups.push(() => runner.stop());

    const res = await runner.runTurn({
      run,
      role,
      thread,
      history: core.threads.transcript(thread.id),
      system: "SYSTEM",
      requester: { type: "owner", id: "owner", name: "Owner" },
      store: () => {},
    });

    const stored = core.replyToThread(thread.id, {
      id: res.messageId,
      authorType: "agent",
      authorId: role.id,
      authorName: role.name,
      runId: run.id,
      content: res.text,
      toolCalls: res.toolCalls,
      ...(res.order ? { order: res.order } : {}),
    });

    const live = assembleLive(events, res.messageId);
    expect(stripVolatile(liveParts(live))).toEqual(stripVolatile(messageParts(stored)));
    expect(messageParts(stored).map((p) => p.kind)).toEqual(["text", "tool", "text"]);
  });

  test("codex app-server: liveParts at end equals messageParts of stored message", async () => {
    const work = tempDir("helm-order-codex-");
    const core = new HelmCore();
    const hub = new EventHub();
    const events: HelmStreamEvent[] = [];
    hub.subscribe((f) => events.push(f.event));

    const role = core.upsertRole({
      role: {
        ...helmAgentTemplate(),
        slug: "codex-order",
        modelConfig: { provider: "acp", model: "mock-large", acpPreset: "codex-acp", acpCwd: work },
      },
    }).role;
    const thread = core.createThread({ roleId: role.id, title: "codex order" });
    core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "INTERLEAVE please", wake: false });
    const run = core.startRun({ agentId: role.id, threadId: thread.id, targetPodId: core.podId });

    const runner = new CodexAppServerRunner({
      core,
      hub,
      logger: silentLogger,
      command: process.execPath,
      args: [MOCK_CODEX],
      mcpUrl: () => "http://127.0.0.1:9/mcp",
      ownerToken: "owner-secret",
      clientVersion: "test",
      access: ownAccess({ PATH: process.env.PATH, HOME: work, MOCK_CODEX_LOG: join(work, "codex.log") }),
    });
    cleanups.push(() => runner.stop());

    const res = await runner.runTurn({
      run,
      role,
      thread,
      history: core.threads.transcript(thread.id),
      system: "SYSTEM",
      requester: { type: "owner", id: "owner", name: "Owner" },
      store: () => {},
    });

    const stored = core.replyToThread(thread.id, {
      id: res.messageId,
      authorType: "agent",
      authorId: role.id,
      authorName: role.name,
      runId: run.id,
      content: res.text,
      toolCalls: res.toolCalls,
      ...(res.order ? { order: res.order } : {}),
    });

    const live = assembleLive(events, res.messageId);
    expect(stripVolatile(liveParts(live))).toEqual(stripVolatile(messageParts(stored)));
    expect(messageParts(stored).map((p) => p.kind)).toEqual(["text", "tool", "text"]);
  });

  test("generic ACP: liveParts at end equals messageParts of stored message", async () => {
    const work = tempDir("helm-order-acp-");
    const t = await startDaemon({ env: { PATH: process.env.PATH, HOME: work, MOCK_ACP_LOG: join(work, "acp.log") } });
    cleanups.push(() => t.stop());

    const roleTemplate: AgentRoleTemplate = {
      slug: "acp-order",
      name: "ACP Order",
      description: "ACP test",
      kind: "permanent",
      defaultDomain: "engineering",
      systemInstructions: "Test agent",
      modelConfig: { provider: "acp", model: "mock-large", acpCommand: process.execPath, acpArgs: [MOCK_ACP], acpCwd: work, acpPreset: "custom" },
      allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
      allowedMcpServers: [],
      autoArchiveSideChats: true,
      isDefaultPack: false,
    };
    const role = t.daemon.core.upsertRole({ role: roleTemplate }).role;
    const thread = t.daemon.core.createThread({ roleId: role.id, title: "acp order" });

    const events: HelmStreamEvent[] = [];
    t.daemon.hub.subscribe((f) => events.push(f.event));

    const { runId } = await t.rpc("threads.send", { threadId: thread.id, content: "PARAGRAPHS" });
    expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");

    const stored = t.daemon.core.threads.transcript(thread.id).find((m) => m.runId === runId && m.authorType === "agent")!;
    expect(stored).toBeDefined();
    expect(stored.order).toBeDefined();
    expect(messageParts(stored).map((p) => p.kind)).toEqual(["text", "tool", "text", "tool", "text"]);

    const live = assembleLive(events, stored.id);
    expect(stripVolatile(liveParts(live))).toEqual(stripVolatile(messageParts(stored)));
  });
});

describe("order across steering, background passOn, continuity checkpoints, cancel, and full disk", () => {
  test("cutReply splits order cleanly and carries still-running tools to the next message at offset 0", () => {
    const tracker = new OrderTracker();
    tracker.addText("Before ");
    tracker.addTool("done_1");
    tracker.addText("middle ");
    tracker.addTool("still_going");
    tracker.addText("after");

    const turn = {
      messageId: newId("message") as MessageId,
      order: tracker,
      toolCalls: new Map<string, ToolCall>([
        ["done_1", { id: "done_1", tool: "shell", input: {}, status: "succeeded" }],
        ["still_going", { id: "still_going", tool: "shell", input: {}, status: "running" }],
      ]),
    };
    const stored: { text: string; messageId: MessageId; toolCalls: ToolCall[]; order?: unknown }[] = [];
    const republished: { id: string; place: { at: number; partIndex: number } }[] = [];

    cutReply(
      turn,
      "Before middle after",
      (part) => stored.push(part),
      (id) => republished.push({ id, place: turn.order.placeOf(id) }),
    );

    expect(stored).toHaveLength(1);
    expect(stored[0]!.text).toBe("Before middle after");
    expect(stored[0]!.toolCalls.map((c) => c.id)).toEqual(["done_1"]);
    expect(stored[0]!.order).toEqual([{ text: 7 }, { tool: "done_1" }, { text: 12 }]);
    expect(republished).toEqual([{ id: "still_going", place: { at: 0, partIndex: 0 } }]);
    expect(turn.order.snapshot()).toEqual([{ tool: "still_going" }]);
  });

  test("continuity checkpoints: RunRecorder → liveDifference (with places) → postEarlierPart preserves exact order", () => {
    const core = new HelmCore();
    const role = core.upsertRole({ role: helmAgentTemplate() }).role;
    const thread = core.createThread({ roleId: role.id, title: "checkpoint order" });
    const run = core.startRun({ agentId: role.id, threadId: thread.id, targetPodId: core.podId });

    const messageId = newId("message") as MessageId;
    const recorder = new RunRecorder({ runId: run.id, threadId: thread.id, podId: core.podId, epoch: 1 });
    const tc1: ToolCall = { id: "c1", tool: "helm_task_list", input: {}, status: "succeeded", output: [] };
    const tc2: ToolCall = { id: "c2", tool: "helm_task_create", input: { title: "X" }, status: "running" };

    recorder.add({ type: "message.delta", threadId: thread.id, runId: run.id, messageId, delta: "Checking…", offset: 0, partIndex: 0 });
    const snap1 = recorder.snapshot();
    recorder.add({ type: "message.tool_call", threadId: thread.id, runId: run.id, messageId, toolCall: tc1, at: 9, partIndex: 1 });
    recorder.add({ type: "message.delta", threadId: thread.id, runId: run.id, messageId, delta: "\n\nCreating task.", offset: 9, partIndex: 2 });
    recorder.add({ type: "message.tool_call", threadId: thread.id, runId: run.id, messageId, toolCall: tc2, at: 25, partIndex: 3 });
    const snap2 = recorder.snapshot();

    // Incremental diff carries exact offset/at/partIndex
    const diff1 = liveDifference(undefined, snap1);
    const diff2 = liveDifference(snap1, snap2);
    expect(diff1).toEqual([
      { type: "message.delta", threadId: thread.id, runId: run.id, messageId, delta: "Checking…", offset: 0, partIndex: 0 },
    ]);
    expect(diff2.map((e) => (e.type === "message.delta" ? [e.type, e.offset, e.partIndex] : [e.type, e.at, e.partIndex]))).toEqual([
      ["message.tool_call", 9, 1],
      ["message.delta", 9, 2],
      ["message.tool_call", 25, 3],
    ]);

    // Handover / restart posts the checkpoint as an ordered ThreadMessage
    postEarlierPart(core, run, snap2);
    const stored = core.threads.getMessage(messageId)!;
    expect(stored).toBeDefined();
    expect(stored.order).toEqual([{ text: 9 }, { tool: "c1" }, { text: 16 }, { tool: "c2" }]);
    expect(messageParts(stored).map((p) => p.kind)).toEqual(["text", "tool", "text", "tool"]);

    const liveFromDiff = assembleLive([...diff1, ...diff2], messageId);
    expect(liveParts(liveFromDiff).map((p) => p.kind)).toEqual(messageParts(stored).map((p) => p.kind));
  });

  test("cancel mid-tool keeps partial text, stopped tool call, and exact order", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let entered = false;
    const t = await startDaemon({
      script: () => ({ text: "Starting slow work.", toolCalls: [{ id: "tc_slow", name: "slow_test_tool", input: {} }] }),
    });
    cleanups.push(() => {
      release();
      return t.stop();
    });
    t.daemon.tools.register({
      name: "slow_test_tool",
      title: "Slow test tool",
      description: "Blocks until cancelled",
      input: z.object({}),
      run: async () => {
        entered = true;
        await hold;
        return { ok: true };
      },
    });

    const events: HelmStreamEvent[] = [];
    t.daemon.hub.subscribe((f) => events.push(f.event));

    const { runId, threadId } = await t.rpc("run.dispatch", { agent: "helm", content: "Do slow work" });
    await until(() => entered);
    await t.rpc("runs.cancel", { runId });
    expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("cancelled");

    const stored = await until(() => t.daemon.core.threads.transcript(threadId).find((m) => m.runId === runId && m.authorType === "agent"));
    expect(stored.content).toBe("Starting slow work.");
    expect(stored.toolCalls).toHaveLength(1);
    expect(stored.toolCalls[0]!.status).toBe("stopped");
    expect(stored.order).toEqual([{ text: "Starting slow work.".length }, { tool: "tc_slow" }]);
    expect(messageParts(stored).map((p) => p.kind)).toEqual(["text", "tool"]);

    const live = assembleLive(events, stored.id);
    expect(liveParts(live).map((p) => p.kind)).toEqual(["text", "tool"]);
  });

  test("full disk while persisting helm_show fails cleanly without crashing, and succeeds once room returns", async () => {
    const t = await startDaemon();
    cleanups.push(() => t.stop());
    const { core } = t.daemon;
    const thread = core.createThread({ title: "full disk ui" });

    // Fill SQLite so writes fail with "database or disk is full"
    core.db.exec("create table filler (x)");
    core.db.exec("pragma max_page_count = 1");
    expect(() => {
      for (;;) core.db.run("insert into filler values (randomblob(4000))");
    }).toThrow("database or disk is full");

    const failed = await t.daemon.tools.invoke(
      "helm_show",
      {
        title: "Disk test",
        fallback: "Summary",
        kind: "blocks",
        blocks: [{ type: "markdown", content: "x".repeat(12_000) }],
      },
      { threadId: thread.id, requester: { type: "owner", id: "owner", name: "Owner" } },
    );
    expect(failed.status).toBe("error");
    if (failed.status === "error") expect(failed.error).toContain("full");

    // Make room again and verify helm_show now stores cleanly
    core.db.exec("pragma max_page_count = 1000000");
    core.db.exec("drop table filler");

    const ok = await t.daemon.tools.invoke(
      "helm_show",
      {
        title: "Disk test",
        fallback: "Summary",
        kind: "blocks",
        blocks: [{ type: "markdown", content: "hello" }],
      },
      { threadId: thread.id, requester: { type: "owner", id: "owner", name: "Owner" } },
    );
    expect(ok.status).toBe("ok");
    if (ok.status === "ok") expect(String(ok.output)).toMatch(/^shown as ui_/);
    expect(core.chatUis.listByThread(thread.id)).toHaveLength(1);
  });
});

describe("helm_show validation, limits, blob store, chats.uis RPC, and model history", () => {
  test("validation returns crisp single-line actionable errors and enforces limits", async () => {
    const t = await startDaemon();
    cleanups.push(() => t.stop());
    const thread = t.daemon.core.createThread({ title: "show validation" });
    const ctx = { threadId: thread.id, requester: { type: "owner" as const, id: "owner", name: "Owner" } };

    const badCases: [unknown, RegExp][] = [
      [{ fallback: "f", kind: "blocks", blocks: [{ type: "markdown", content: "a" }] }, /title/i],
      [{ title: "T", kind: "blocks", blocks: [{ type: "markdown", content: "a" }] }, /fallback/i],
      [{ title: "T", fallback: "f", kind: "bogus" }, /kind/i],
      [{ title: "T", fallback: "f", kind: "blocks", blocks: [] }, /non-empty blocks/i],
      [
        {
          title: "T",
          fallback: "f",
          kind: "blocks",
          blocks: Array.from({ length: CHAT_UI_MAX_BLOCKS + 1 }, () => ({ type: "markdown", content: "x" })),
        },
        /too many blocks/i,
      ],
      [{ title: "T", fallback: "f", kind: "blocks", blocks: [{ type: "widget" }] }, /unknown type/i],
      [{ title: "T", fallback: "f", kind: "html", html: "" }, /non-empty html/i],
      [{ title: "T", fallback: "f", kind: "html", html: "<p>hi</p>", height: -5 }, /height/i],
      [
        {
          title: "T",
          fallback: "f",
          kind: "html",
          html: "<p>hi</p>",
          actions: [
            { name: "go", server: "helm", tool: "helm_task_list" },
            { name: "go", server: "helm", tool: "helm_task_list" },
          ],
        },
        /duplicate action/i,
      ],
      [{ title: "T", fallback: "f", kind: "html", html: "x".repeat(CHAT_UI_MAX_PAYLOAD_BYTES + 100) }, /too large/i],
      [{ title: "T", fallback: "f", kind: "app", app: { appId: "bad-id" } }, /app\.appId/i],
      [{ title: "T", fallback: "f", kind: "app", app: { appId: "app_01H00000000000000000000000" } }, /Unknown app/i],
    ];

    for (const [input, pattern] of badCases) {
      const res = await t.daemon.tools.invoke("helm_show", input, ctx);
      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.error).not.toContain("\n");
        expect(res.error).toMatch(pattern);
      }
    }
  });

  test("warnings report broken views without rejecting, and kind=app captures snapshot + draft warning", async () => {
    const t = await startDaemon();
    cleanups.push(() => t.stop());
    const thread = t.daemon.core.createThread({ title: "show warnings" });
    const ctx = { threadId: thread.id, requester: { type: "owner" as const, id: "owner", name: "Owner" } };

    // HTML with network + localStorage + missing MCP server action + raw HTML fallback
    const htmlRes = await t.daemon.tools.invoke(
      "helm_show",
      {
        title: "Risky view",
        fallback: "<div>raw html</div>",
        kind: "html",
        html: '<script src="https://cdn.example/a.js"></script><script>localStorage.setItem("k","v")</script>',
        actions: [{ name: "run", server: "missing_mcp", tool: "do_thing" }],
      },
      ctx,
    );
    expect(htmlRes.status).toBe("ok");
    if (htmlRes.status === "ok") {
      const out = String(htmlRes.output);
      expect(out).toMatch(/^shown as ui_/);
      expect(out).toContain("Warnings:");
      expect(out).toContain("no network access");
      expect(out).toContain("opaque origin");
      expect(out).toContain('MCP server "missing_mcp"');
      expect(out).toContain("raw HTML");
    }

    // Studio draft app snapshot + warning
    const created = t.daemon.studio.create({ name: "Orders" });
    const appRes = await t.daemon.tools.invoke(
      "helm_show",
      {
        title: "Orders view",
        fallback: "Orders summary",
        kind: "app",
        app: { appId: created.summary.id },
      },
      ctx,
    );
    expect(appRes.status).toBe("ok");
    if (appRes.status === "ok") {
      expect(String(appRes.output)).toMatch(/^shown as ui_/);
      expect(String(appRes.output)).toContain("not published yet");
    }
    const storedAppUi = t.daemon.core.chatUis.listByThread(thread.id).find((u) => u.kind === "app")!;
    expect(storedAppUi.payload.snapshotAt).toBeDefined();
    expect(storedAppUi.payload.snapshot).toMatchObject({ appName: "Orders", draftOnly: true });

    // Unknown pageId returns a single-line error
    const badPage = await t.daemon.tools.invoke(
      "helm_show",
      {
        title: "Bad page",
        fallback: "Summary",
        kind: "app",
        app: { appId: created.summary.id, pageId: "pg_missing" },
      },
      ctx,
    );
    expect(badPage.status).toBe("error");
    if (badPage.status === "error") {
      expect(badPage.error).not.toContain("\n");
      expect(badPage.error).toContain("pg_missing");
    }
  });

  test("payload over 64 KB spills to attachment store by hash, deduplicates, and resolves via chats.uis RPC", async () => {
    const t = await startDaemon();
    cleanups.push(() => t.stop());
    const thread = t.daemon.core.createThread({ title: "large ui" });
    const stream = await openStream(t.url);
    cleanups.push(() => stream.close());
    await stream.waitFor((f) => f.kind === "hello");
    stream.send({ kind: "subscribe", topics: ["message"] });
    await Bun.sleep(20);

    const bigHtml = `<main>${"A".repeat(CHAT_UI_INLINE_MAX_BYTES + 2048)}</main>`;
    const ctx = { threadId: thread.id, requester: { type: "owner" as const, id: "owner", name: "Owner" } };

    const first = await t.daemon.tools.invoke("helm_show", { title: "Big 1", fallback: "Big summary", kind: "html", html: bigHtml }, ctx);
    const second = await t.daemon.tools.invoke("helm_show", { title: "Big 2", fallback: "Big summary", kind: "html", html: bigHtml }, ctx);
    expect(first.status).toBe("ok");
    expect(second.status).toBe("ok");

    // Live WebSocket event `message.ui` arrived
    const uiEvent = await stream.waitEvent("message.ui", (e) => e.ui.threadId === thread.id);
    expect(uiEvent.ui.title).toBe("Big 1");

    // Without includePayloads: returns compact blob ref, identical content-addressed attachmentId for both
    const compact = await t.rpc("chats.uis", { threadId: thread.id, includePayloads: false });
    expect(compact.items).toHaveLength(2);
    const blob1 = compact.items[0]!.payload.blob;
    const blob2 = compact.items[1]!.payload.blob;
    expect(blob1).toBeDefined();
    expect(blob1!.attachmentId).toMatch(/^att_ui_[0-9a-f]{64}$/);
    expect(blob1!.attachmentId).toBe(blob2!.attachmentId);
    expect(compact.items[0]!.payload.html).toBeUndefined();
    expect(chatUiBlobAttachmentId(JSON.stringify(compact.items[0]!.payload))).toBe(blob1!.attachmentId);

    // With includePayloads: true (default): resolves full HTML from AttachmentStore
    const full = await t.rpc("chats.uis", { threadId: thread.id });
    expect(full.items[0]!.payload.html).toBe(bigHtml);
    expect(full.items[0]!.payload.blob).toBeUndefined();

    // Filter by explicit ids
    const byId = await t.rpc("chats.uis", { ids: [compact.items[1]!.id] });
    expect(byId.items.map((u) => u.id)).toEqual([compact.items[1]!.id]);
    expect(byId.items[0]!.payload.html).toBe(bigHtml);
  });

  test("later turns read the UI fallback (not raw payload) in both direct API and harness prompts, and prompt includes the two-sentence rule", async () => {
    let call = 0;
    const t = await startDaemon({
      script: () => {
        call++;
        if (call === 1) {
          return {
            text: "Here is the Q1 chart.",
            toolCalls: [
              {
                id: "tc_show_1",
                name: "helm_show",
                input: {
                  title: "Q1 Revenue",
                  fallback: "Jan $10k, Feb $14k, Mar $19k (total $43k)",
                  kind: "html",
                  html: "<div class='secret-raw-markup'>CHART_INTERNAL_TOKEN</div>",
                },
              },
            ],
          };
        }
        if (call === 2) return { text: "March was the highest month." };
        return { text: "The total was $43k." };
      },
    });
    cleanups.push(() => t.stop());

    const events: HelmStreamEvent[] = [];
    t.daemon.hub.subscribe((f) => events.push(f.event));

    // Turn 1 shows the UI
    const first = await t.rpc("run.dispatch", { agent: "helm", content: "Show Q1 revenue" });
    expect((await t.daemon.runtime.waitForRun(first.runId)).status).toBe("completed");
    expect(t.llm.requests[0]!.system).toContain(HELM_SHOW_PROMPT_RULE);

    const uis = t.daemon.core.chatUis.listByThread(first.threadId);
    expect(uis).toHaveLength(1);
    const ui = uis[0]!;
    expect(ui.toolCallId).toBe("tc_show_1");

    // Live vs stored message parts both include the inline `ui` part in exact order
    const storedMsg = t.daemon.core.threads.transcript(first.threadId).find((m) => m.runId === first.runId && m.authorType === "agent")!;
    expect(messageParts(storedMsg, { uis }).map((p) => p.kind)).toEqual(["text", "ui", "text"]);
    const live = assembleLive(events, storedMsg.id, uis);
    expect(stripVolatile(liveParts(live, { uis }))).toEqual(stripVolatile(messageParts(storedMsg, { uis })));

    // Turn 2: direct-API model receives the UI's title + fallback, never the raw HTML
    const second = await t.rpc("threads.send", { threadId: first.threadId, content: "What was the total?" });
    expect((await t.daemon.runtime.waitForRun(second.runId)).status).toBe("completed");
    const turn2History = t.llm.requests
      .at(-1)!
      .messages.flatMap((m) => m.content.map((b) => (b.type === "text" ? b.text : "")))
      .join("\n");
    expect(turn2History).toContain(`[UI "Q1 Revenue" (${ui.id})]`);
    expect(turn2History).toContain("Jan $10k, Feb $14k, Mar $19k (total $43k)");
    expect(turn2History).not.toContain("CHART_INTERNAL_TOKEN");

    // Harness promptTurn (ACP / Codex / Claude CLI) also includes the UI's fallback, never the raw HTML
    const role = t.daemon.core.getRole(t.daemon.core.getDefaultRoleId()!)!;
    const thread = t.daemon.core.getThread(first.threadId)!;
    const { lines } = promptTurn(
      { history: t.daemon.core.threads.recentTranscript(first.threadId, 20), role, thread },
      newCursor(),
      t.daemon.core,
    );
    const joined = lines.join("\n");
    expect(joined).toContain(`[UI "Q1 Revenue" (${ui.id})]`);
    expect(joined).toContain("Jan $10k, Feb $14k, Mar $19k (total $43k)");
    expect(joined).not.toContain("CHART_INTERNAL_TOKEN");
  });
});
